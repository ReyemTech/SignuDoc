import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import {
  createPersonalEnvelopeFolder,
  createPersonalEnvelopeTag,
  EnvelopeOrganizationError,
} from "@/lib/envelope-organization";
import { createEnvelopeOrganizationSchema } from "@/lib/schemas/envelope-organization";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";

export async function POST(request: Request) {
  const session = await requireVerifiedSenderSession(request);
  if (session instanceof Response) return session;

  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  ) {
    return NextResponse.json(
      { error: "Send the folder or tag as JSON." },
      { status: 415 },
    );
  }

  const parsed = createEnvelopeOrganizationSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Enter a valid folder or tag name." },
      { status: 400 },
    );
  }

  try {
    const label =
      parsed.data.kind === "folder"
        ? await createPersonalEnvelopeFolder(session.user.id, parsed.data)
        : await createPersonalEnvelopeTag(session.user.id, parsed.data);
    return NextResponse.json(label, { status: 201 });
  } catch (error) {
    if (error instanceof EnvelopeOrganizationError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "envelope_organization_create_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while creating a personal folder or tag.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to create this folder or tag." },
      { status: 500 },
    );
  }
}
