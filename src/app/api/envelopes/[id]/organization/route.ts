import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import {
  EnvelopeOrganizationError,
  setEnvelopeOrganization,
} from "@/lib/envelope-organization";
import { setEnvelopeOrganizationSchema } from "@/lib/schemas/envelope-organization";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";

export async function PATCH(
  request: Request,
  context: RouteContext<"/api/envelopes/[id]/organization">,
) {
  const session = await requireVerifiedSenderSession(request);
  if (session instanceof Response) return session;

  const { id } = await context.params;
  // Envelope IDs are stored as text. PostgreSQL cannot store a NUL byte.
  if (!id || id.includes("\0")) {
    return NextResponse.json(
      { error: "Choose a valid envelope." },
      { status: 400 },
    );
  }

  const parsed = setEnvelopeOrganizationSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Choose one folder and up to 20 distinct tags." },
      { status: 400 },
    );
  }

  try {
    await setEnvelopeOrganization(session.user.id, id, parsed.data);
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    if (error instanceof EnvelopeOrganizationError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "envelope_organization_assignment_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while organizing an envelope.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to organize this envelope." },
      { status: 500 },
    );
  }
}
