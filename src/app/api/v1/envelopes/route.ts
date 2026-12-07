import { createHash } from "node:crypto";

import { MAX_JSON_BODY_BYTES, readBodyWithin } from "@/lib/api/body";
import { apiError, apiJson, bodyTooLarge } from "@/lib/api/http";
import {
  apiCreateEnvelopeSchema,
  apiListQuerySchema,
  createEnvelopeForApi,
  describeZodError,
  getApiEnvelope,
  listApiEnvelopes,
} from "@/lib/api/envelopes";
import {
  API_CREATE_LIMIT,
  API_SEND_LIMIT,
  handleApi,
  apiErrorFor,
  isKept,
  runIdempotently,
} from "@/lib/api/route";
import { pendingUploadKeyFor } from "@/lib/api/uploads";
import { withPendingUploadSources } from "@/lib/services/pending-uploads";
import { createStorageService } from "@/lib/services/storage";
import { MAX_UPLOAD_SIZE_BYTES } from "@/lib/types/domain";

// GET lists the key's envelopes, newest first. POST creates one from a PDF
// with its signers and fields, and sends it too if asked. See docs/api.md.

export async function GET(request: Request) {
  return handleApi(
    request,
    "read",
    "api_envelope_list_failure",
    async ({ actor }) => {
      const url = new URL(request.url);
      const query = apiListQuerySchema.safeParse({
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: url.searchParams.get("limit") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
      });

      if (!query.success) {
        return apiError(400, "invalid_request", describeZodError(query.error));
      }

      const page = await listApiEnvelopes(
        actor.userId,
        query.data,
        undefined,
        actor.scope === "prepare" ? { apiKeyId: actor.apiKeyId } : undefined,
      );

      if (!page) {
        return apiError(
          400,
          "invalid_request",
          "cursor: not a cursor this API gave out.",
        );
      }

      return apiJson({
        data: page.data,
        nextCursor: page.nextCursor,
        object: "list",
      });
    },
  );
}

export async function POST(request: Request) {
  return handleApi(
    request,
    "prepare",
    "api_envelope_create_failure",
    async (context) => {
      const contentType = request.headers.get("content-type") ?? "";
      const isMultipart = contentType
        .toLowerCase()
        .startsWith("multipart/form-data");
      // A PDF comes as multipart, allowed a little over the PDF limit for
      // the form's own parts. Anything else is JSON and held to the JSON
      // limit. Reading stops at the limit, so an oversized request is
      // never held whole.
      const raw = await readBodyWithin(
        request,
        isMultipart ? MAX_UPLOAD_SIZE_BYTES + 256 * 1024 : MAX_JSON_BODY_BYTES,
      );

      if (!raw) {
        return bodyTooLarge();
      }

      let data: unknown;
      let fileSource:
        { body: Uint8Array; contentType: string; filename: string } | undefined;
      let singularUpload: { uploadId: string; filename: string } | undefined;
      let fingerprint: Uint8Array | string = raw;

      if (isMultipart) {
        const form = await new Request(request.url, {
          body: raw,
          headers: { "content-type": contentType },
          method: "POST",
        })
          .formData()
          .catch(() => null);
        const file = form?.get("file");
        const json = form?.get("data");

        if (
          !(file instanceof File) ||
          form?.getAll("file").length !== 1 ||
          typeof json !== "string"
        ) {
          return apiError(
            400,
            "invalid_request",
            'Send a "file" part with the PDF and a "data" part with the envelope as JSON.',
          );
        }

        data = parseJson(json);
        const fileBytes = new Uint8Array(await file.arrayBuffer());

        // A multipart body differs on every send (its boundary is random),
        // so a retry is recognised by what it carries instead, file name
        // and type included.
        fingerprint = JSON.stringify([
          json,
          file.name,
          file.type,
          createHash("sha256").update(fileBytes).digest("hex"),
        ]);
        fileSource = {
          body: fileBytes,
          contentType: file.type || "application/pdf",
          filename: file.name || "document.pdf",
        };
      } else if (contentType.toLowerCase().includes("application/json")) {
        const body = parseJson(new TextDecoder().decode(raw));
        if (typeof body === "object" && body !== null && "uploadId" in body) {
          if (
            typeof body.uploadId !== "string" ||
            !pendingUploadKeyFor(context.actor.userId, body.uploadId) ||
            "documents" in body
          ) {
            return apiError(
              400,
              "invalid_request",
              "Use a single uploadId or an ordered documents collection.",
            );
          }
          singularUpload = {
            uploadId: body.uploadId,
            filename:
              "filename" in body && typeof body.filename === "string"
                ? body.filename.slice(0, 255)
                : "document.pdf",
          };
        }
        data = body;
      } else {
        return apiError(
          400,
          "invalid_request",
          "Send multipart/form-data with the PDF, or JSON with an uploadId.",
        );
      }

      if (data === undefined) {
        return apiError(
          400,
          "invalid_request",
          "The envelope data is not valid JSON.",
        );
      }

      const input = apiCreateEnvelopeSchema.safeParse(data);

      if (!input.success) {
        return apiError(400, "invalid_request", describeZodError(input.error));
      }

      const uploads =
        input.data.documents ?? (singularUpload ? [singularUpload] : undefined);
      if (fileSource ? uploads !== undefined : !uploads) {
        return apiError(
          400,
          "invalid_request",
          "Use one multipart PDF or JSON with upload references.",
        );
      }

      return runIdempotently(
        context,
        "POST /api/v1/envelopes",
        fingerprint,
        async (remember) => {
          const envelope = uploads
            ? await withPendingUploadSources(
                context.actor.userId,
                uploads.map(({ uploadId, filename }) => ({
                  key:
                    pendingUploadKeyFor(context.actor.userId, uploadId) ?? "",
                  filename,
                })),
                createStorageService(),
                (sources, committed) =>
                  createEnvelopeForApi(
                    context.actor,
                    input.data,
                    sources,
                    undefined,
                    {
                      onCreated: async (id) => {
                        committed();
                        await remember(id);
                      },
                    },
                  ),
                {
                  discardAfterFailure: (error) => {
                    const refusal = apiErrorFor(error);
                    return (
                      !!singularUpload && !!refusal && isKept(refusal.status)
                    );
                  },
                },
              )
            : await createEnvelopeForApi(
                context.actor,
                input.data,
                fileSource!,
                undefined,
                { onCreated: remember },
              );
          return { body: envelope, status: 201 };
        },
        async (envelopeId) => {
          const envelope = await getApiEnvelope(
            context.actor.userId,
            envelopeId,
            undefined,
            context.actor.scope === "prepare"
              ? { apiKeyId: context.actor.apiKeyId }
              : undefined,
          );

          return envelope
            ? { body: envelope, status: 201 }
            : {
                body: {
                  error: { code: "not_found", message: "Envelope not found." },
                },
                status: 404,
              };
        },
        input.data.send
          ? [API_CREATE_LIMIT, API_SEND_LIMIT]
          : [API_CREATE_LIMIT],
      );
    },
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
