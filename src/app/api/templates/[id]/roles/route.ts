import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { replaceTemplateRoles } from "@/lib/template-editing";
import { TemplateError } from "@/lib/templates";

type TemplateRolesRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

// Names a template's roles and sets their signing order. Its owner's only:
// anyone else's template answers "not found".

export async function PUT(
  request: Request,
  context: TemplateRolesRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;
  const body = (await request.json().catch(() => null)) as unknown;

  try {
    const result = await replaceTemplateRoles(
      session.user.id,
      id,
      body,
      getDb(),
    );

    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message ?? "Invalid signer request." },
        { status: 400 },
      );
    }

    if (error instanceof TemplateError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "template_roles_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while updating a template's signers.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to update this template's signers." },
      { status: 500 },
    );
  }
}
