import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { buildContentDisposition } from "@/lib/services/storage";
import { getTemplateDocumentForUser } from "@/lib/template-editing";
import { TemplateError } from "@/lib/templates";

type TemplateDocumentRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

// The template's PDF, drawn by its owner's field editor.

export async function GET(
  request: Request,
  context: TemplateDocumentRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;

  try {
    const document = await getTemplateDocumentForUser(session.user.id, id, {
      database: getDb(),
    });

    return new Response(document.body.slice().buffer as ArrayBuffer, {
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": buildContentDisposition(
          document.fileName,
          "inline",
        ),
        "content-length": String(document.body.length),
        "content-type": "application/pdf",
        "x-content-type-options": "nosniff",
      },
      status: 200,
    });
  } catch (error) {
    if (error instanceof TemplateError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "template_document_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while reading a template's document.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to open this template's document." },
      { status: 500 },
    );
  }
}
