import { getDraftEnvelopeDocumentForUser } from "@/lib/envelopes";
import { buildContentDisposition } from "@/lib/services/storage";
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

      const envelope = await getApiEnvelope(
        actor.userId,
        id,
        undefined,
        actor.scope === "prepare" ? { apiKeyId: actor.apiKeyId } : undefined,
      );

      if (!envelope) {
        return apiError(404, "not_found", "Envelope not found.");
      }

      if (!type) {
        const documentId = new URL(request.url).searchParams.get("documentId");
        if (!documentId)
          return apiError(400, "invalid_request", "Specify a documentId.");
        const document = await getDraftEnvelopeDocumentForUser(
          actor.userId,
          id,
          { documentId },
        );
        await recordRequestEvidence({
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
        });
        return new Response(document.body.slice().buffer as ArrayBuffer, {
          headers: {
            "cache-control": "private, no-store",
            "content-type": "application/pdf",
            "x-content-type-options": "nosniff",
            "content-disposition": buildContentDisposition(
              document.fileName,
              "inline",
            ),
          },
        });
      }
      const download = await getSenderEnvelopeDownload(actor.userId, id, type);
      const response = await createDownloadResponse(download);

      if (response.ok) {
        await recordRequestEvidence({
          actorType: "sender",
          envelopeId: download.envelopeId,
          event: "downloaded",
          headers: request.headers,
          ipAddress: getClientIpAddress(request.headers),
          metadata: {
            fileSha256: download.fileSha256 ?? null,
            fileType: download.fileType,
            signedDocumentSha256: download.signedDocumentSha256 ?? null,
            sourceDocumentSha256: download.sourceDocumentSha256,
            viewerUserId: actor.userId,
          },
          userAgent: request.headers.get("user-agent"),
        });
      }

      return response;
    },
  );
}
