import { getOwnedSourcePreview } from "@/lib/envelope-documents";
import { getDb } from "@/lib/db/connection";
import { apiError } from "@/lib/api/http";
import { getApiEnvelope } from "@/lib/api/envelopes";
import { handleApi } from "@/lib/api/route";
import { createDownloadResponse } from "@/lib/download-response";
import { getSenderEnvelopeDownload } from "@/lib/downloads";
import { getClientIpAddress } from "@/lib/security/request";
import { recordRequestEvidence } from "@/lib/services/request-evidence";

type Context = { params: Promise<{ file: string; id: string }> };

const FILE_TYPES = { certificate: "evidence", signed: "signed" } as const;

// The signed PDF (once completed) or the certificate of completion (once
// completed, declined or voided).
export async function GET(request: Request, context: Context) {
  const { file, id } = await context.params;

  return handleApi(
    request,
    "read",
    "api_envelope_file_failure",
    async ({ actor }) => {
      // Own keys only, so a name like "constructor" is a 404 too.
      const type = Object.hasOwn(FILE_TYPES, file)
        ? FILE_TYPES[file as keyof typeof FILE_TYPES]
        : undefined;

      if (!type && file !== "original") {
        return apiError(
          404,
          "not_found",
          "Ask for files/signed or files/certificate.",
        );
      }

      if (!type) {
        const documentId = new URL(request.url).searchParams.get("documentId");
        if (!documentId)
          return apiError(400, "invalid_request", "Specify a documentId.");
        const document = await getOwnedSourcePreview(
          getDb(),
          actor.userId,
          id,
          documentId,
          actor.scope === "prepare" ? actor.apiKeyId : undefined,
        );
        if (!document) return apiError(404, "not_found", "Document not found.");
        return createDownloadResponse(document, {
          disposition: "inline",
          beforeSend: () =>
            recordRequestEvidence({
              actorType: "sender",
              envelopeId: id,
              event: "document_requested",
              headers: request.headers,
              ipAddress: getClientIpAddress(request.headers),
              userAgent: request.headers.get("user-agent"),
              metadata: {
                documentId,
                fileType: "original",
                sourceDocumentSha256: document.sourcePdfSha256,
                viewerUserId: actor.userId,
              },
            }),
        });
      }
      const envelope = await getApiEnvelope(
        actor.userId,
        id,
        undefined,
        actor.scope === "prepare" ? { apiKeyId: actor.apiKeyId } : undefined,
      );

      if (!envelope) {
        return apiError(404, "not_found", "Envelope not found.");
      }

      const documentId = new URL(request.url).searchParams.get("documentId");
      if (
        envelope.status === "completed" &&
        envelope.documents.length > 1 &&
        documentId === null
      )
        return Response.json(
          { documents: envelope.documents },
          { headers: { "cache-control": "private, no-store" } },
        );
      const download = await getSenderEnvelopeDownload(actor.userId, id, type, {
        documentId,
      });
      return createDownloadResponse(download, {
        beforeSend: () =>
          recordRequestEvidence({
            actorType: "sender",
            envelopeId: download.envelopeId,
            event: "downloaded",
            headers: request.headers,
            ipAddress: getClientIpAddress(request.headers),
            metadata: {
              documentId: download.documentId,
              fileSha256: download.fileSha256 ?? null,
              fileType: download.fileType,
              signedDocumentSha256: download.signedDocumentSha256 ?? null,
              sourceDocumentSha256: download.sourceDocumentSha256,
              viewerUserId: actor.userId,
            },
            userAgent: request.headers.get("user-agent"),
          }),
      });
    },
  );
}
