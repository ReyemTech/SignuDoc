import { NextResponse } from "next/server";
import { z } from "zod";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import {
  deletePersonalEnvelopeFolder,
  deletePersonalEnvelopeTag,
  EnvelopeOrganizationError,
  renamePersonalEnvelopeFolder,
  renamePersonalEnvelopeTag,
} from "@/lib/envelope-organization";
import {
  personalEnvelopeOrganizationIdSchema,
  renamePersonalEnvelopeFolderSchema,
  renamePersonalEnvelopeTagSchema,
} from "@/lib/schemas/envelope-organization";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";

const labelParamsSchema = z.object({
  kind: z.enum(["folder", "tag"]),
  id: personalEnvelopeOrganizationIdSchema,
});
type LabelRouteContext = RouteContext<"/api/envelope-organization/[kind]/[id]">;

export async function PATCH(request: Request, context: LabelRouteContext) {
  return changeLabel(request, context, "rename");
}

export async function DELETE(request: Request, context: LabelRouteContext) {
  return changeLabel(request, context, "delete");
}

async function changeLabel(
  request: Request,
  context: LabelRouteContext,
  action: "rename" | "delete",
) {
  const session = await requireVerifiedSenderSession(request);
  if (session instanceof Response) return session;

  const params = labelParamsSchema.safeParse(await context.params);
  if (!params.success) {
    return NextResponse.json(
      { error: "Choose a valid folder or tag." },
      { status: 400 },
    );
  }

  const { id, kind } = params.data;
  try {
    if (action === "rename") {
      const schema =
        kind === "folder"
          ? renamePersonalEnvelopeFolderSchema
          : renamePersonalEnvelopeTagSchema;
      const parsed = schema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) {
        return NextResponse.json(
          { error: `Enter a valid ${kind} name.` },
          { status: 400 },
        );
      }

      const rename =
        kind === "folder"
          ? renamePersonalEnvelopeFolder
          : renamePersonalEnvelopeTag;
      return NextResponse.json(await rename(session.user.id, id, parsed.data));
    }

    const remove =
      kind === "folder"
        ? deletePersonalEnvelopeFolder
        : deletePersonalEnvelopeTag;
    await remove(session.user.id, id);
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    if (error instanceof EnvelopeOrganizationError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: `envelope_organization_${action}_failure`,
      ipAddress: getClientIpAddress(request.headers),
      message: `Unexpected failure while attempting to ${action} a personal ${kind}.`,
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: `Unable to ${action} this ${kind}.` },
      { status: 500 },
    );
  }
}
