import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { ZodError } from "zod";

import { recordAdminActivity } from "@/lib/services/admin-activity";
import {
  deleteTemplate,
  setTemplateSharing,
  TemplateError,
} from "@/lib/templates";

type TemplateRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

export async function DELETE(request: Request, context: TemplateRouteContext) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;

  try {
    const deleted = await deleteTemplate(session.user.id, id, {
      database: getDb(),
    });

    // An administrator removing a template someone else shared.
    if (deleted.ownerUserId !== session.user.id) {
      await recordAdminActivity({
        event: "shared_template_deleted",
        metadata: {
          ownerEmail: deleted.ownerEmail,
          templateId: deleted.id,
          templateName: deleted.name,
        },
        request,
        user: session.user,
      });
    }

    return NextResponse.json({ deletedTemplateId: id }, { status: 200 });
  } catch (error) {
    if (error instanceof TemplateError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "template_delete_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while deleting a template.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to delete this template." },
      { status: 500 },
    );
  }
}

/** Shares the template with the owner's teams, or stops sharing it. */
export async function PATCH(request: Request, context: TemplateRouteContext) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;
  const body = (await request.json().catch(() => null)) as unknown;

  try {
    const changed = await setTemplateSharing(
      session.user.id,
      id,
      body,
      getDb(),
    );

    if (changed) {
      await recordAdminActivity({
        event: "template_sharing_changed",
        metadata: {
          shared: changed.sharedWithTeams,
          templateId: changed.id,
          templateName: changed.name,
        },
        request,
        user: session.user,
      });
    }

    return NextResponse.json(
      {
        sharedWithTeams:
          changed?.sharedWithTeams ??
          (body as { sharedWithTeams?: boolean }).sharedWithTeams,
        templateId: id,
      },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof ZodError) {
      return NextResponse.json(
        { error: "Say whether to share the template." },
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
      category: "template_share_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while changing a template's sharing.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to change this template's sharing." },
      { status: 500 },
    );
  }
}
