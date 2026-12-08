import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { DownloadAccessError } from "@/lib/downloads";
import { createDownloadResponse } from "@/lib/download-response";
import { getOwnedSourcePreview } from "@/lib/envelope-documents";
import { resolveEnvelopeViewerAccess } from "@/lib/envelope-access";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { recordSystemAuditEvent } from "@/lib/services/system-audit";
import { recordRequestEvidence } from "@/lib/services/request-evidence";

type EnvelopeDocumentRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

export async function GET(
  request: Request,
  context: EnvelopeDocumentRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id } = await context.params;

  try {
    // Its sender's, or, once sent, a teammate's or any administrator's.
    const access = await resolveEnvelopeViewerAccess(
      session.user.id,
      id,
      getDb(),
    );
    if (!access) throw new DownloadAccessError("Envelope not found.", 404);
    const documentId = new URL(request.url).searchParams.get("documentId");
    const document = await getOwnedSourcePreview(
      getDb(),
      access.ownerUserId,
      id,
      documentId,
    );
    if (!document) throw new DownloadAccessError("Document not found.", 404);
    return await createDownloadResponse(document, {
      disposition: "inline",
      beforeSend: async () => {
        if (!access.viewerIsOwner) {
          // An administrator or a teammate opening someone else's document is
          // on record in the install's audit trail, as a download of its files
          // is. No record, no file.
          await recordSystemAuditEvent({
            actorEmail: session.user.email,
            actorUserId: session.user.id,
            event: "envelope_file_downloaded",
            ipAddress: getClientIpAddress(request.headers),
            metadata: {
              envelopeId: id,
              file: "original",
              ownerEmail: access.ownerEmail,
              ownerUserId: access.ownerUserId,
            },
            targetUserId: access.ownerUserId,
            userAgent: request.headers.get("user-agent"),
          });
        }

        await recordRequestEvidence({
          actorEmail: session.user.email,
          actorType: "sender",
          envelopeId: id,
          event: "document_requested",
          headers: request.headers,
          ipAddress: getClientIpAddress(request.headers),
          metadata: {
            ...(documentId ? { documentId } : {}),
            fileType: "original",
            sourceDocumentSha256: document.sourcePdfSha256,
            viewerUserId: session.user.id,
          },
          userAgent: request.headers.get("user-agent"),
        });
      },
    });
  } catch (error) {
    if (error instanceof DownloadAccessError) {
      return NextResponse.json(
        { error: error.message },
        {
          headers: {
            "cache-control": "private, no-store",
          },
          status: error.statusCode,
        },
      );
    }

    logRouteError(error, {
      category: "draft_envelope_document_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while loading a draft envelope document.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to load this draft document." },
      {
        headers: {
          "cache-control": "private, no-store",
        },
        status: 500,
      },
    );
  }
}
