import { releaseUnownedUpload } from "../draft-storage-recovery.ts";
import { isMultiDocumentEnvelopesEnabled } from "../multi-document-config.ts";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";

import {
  apiCreateEnvelopeSchema,
  createEnvelopeForApi,
  describeZodError,
  getApiEnvelope,
  type ApiEnvelope,
} from "../api/envelopes.ts";
import { EnvelopeMutationError, type DraftPdfSource } from "../envelopes.ts";
import type { ApiContext } from "../api/route.ts";
import { issueApiUpload, pendingUploadKeyFor } from "../api/uploads.ts";
import { getDb } from "../db/connection.ts";
import { DocumentImportError } from "../services/document-import.ts";
import {
  withPendingUploadSources,
  discardPendingUpload,
  PendingUploadError,
  readPendingUpload,
} from "../services/pending-uploads.ts";
import {
  createStorageService,
  supportsMcpDirectUploads,
} from "../services/storage.ts";
import { resolveAppUrl } from "../utils/env.ts";

export const MAX_INLINE_PDF_BYTES = 3 * 1024 * 1024;
const MAX_INLINE_PDF_BASE64_LENGTH = Math.ceil(MAX_INLINE_PDF_BYTES / 3) * 4;

const uploadInputSchema = z.object({}).strict();
const draftInputSchema = z
  .object({
    copyRecipients: apiCreateEnvelopeSchema.shape.copyRecipients,
    fields: apiCreateEnvelopeSchema.shape.fields,
    documents: apiCreateEnvelopeSchema.shape.documents,
    filename: z.string().trim().min(1).max(255).optional(),
    idempotencyKey: z.string().trim().min(1).max(255),
    metadata: apiCreateEnvelopeSchema.shape.metadata,
    pdfBase64: z.string().max(MAX_INLINE_PDF_BASE64_LENGTH).optional(),
    signers: apiCreateEnvelopeSchema.shape.signers,
    title: apiCreateEnvelopeSchema.shape.title,
    uploadId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (
      input.documents
        ? input.filename !== undefined ||
          input.uploadId !== undefined ||
          input.pdfBase64 !== undefined
        : !input.filename ||
          Number(input.pdfBase64 !== undefined) +
            Number(input.uploadId !== undefined) !==
            1
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Provide documents with upload IDs, or one filename with pdfBase64 or uploadId.",
      });
    }
  });

export type DraftToolResult = {
  content: [{ type: "text"; text: string }];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

type Dependencies = {
  applyUploadLimit: (
    context: ApiContext,
    input: { key: string; limit: number; windowMs: number },
  ) => Promise<Response | null>;
  createEnvelopeForApi: typeof createEnvelopeForApi;
  createStorageService: typeof createStorageService;
  discardPendingUpload: typeof discardPendingUpload;
  getDatabase: typeof getDb;
  getApiEnvelope: typeof getApiEnvelope;
  issueApiUpload: typeof issueApiUpload;
  readPendingUpload: typeof readPendingUpload;
  releaseUnownedUpload: typeof releaseUnownedUpload;
  resolveAppUrl: typeof resolveAppUrl;
  runIdempotently: (
    context: ApiContext,
    route: string,
    body: string,
    run: (
      remember: (resourceId: string) => Promise<void>,
    ) => Promise<{ body: unknown; status: number }>,
    recover: (resourceId: string) => Promise<{ body: unknown; status: number }>,
    limits: { key: string; limit: number; windowMs: number }[],
  ) => Promise<Response>;
  supportsMcpDirectUploads: typeof supportsMcpDirectUploads;
};

async function loadApiRoute() {
  return import("../api/route.ts");
}

const productionDependencies: Dependencies = {
  applyUploadLimit: async (...args) =>
    (await loadApiRoute()).applyAccountLimit(...args),
  createEnvelopeForApi,
  createStorageService,
  discardPendingUpload,
  getDatabase: getDb,
  getApiEnvelope,
  issueApiUpload,
  readPendingUpload,
  releaseUnownedUpload,
  resolveAppUrl,
  runIdempotently: async (...args) =>
    (await loadApiRoute()).runIdempotently(...args),
  supportsMcpDirectUploads,
};

function toolResult(
  value: Record<string, unknown>,
  text: string,
): DraftToolResult {
  return { content: [{ type: "text", text }], structuredContent: value };
}

function toolError(message: string): DraftToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function apiMessage(value: unknown): string {
  if (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof value.error === "object" &&
    value.error !== null &&
    "message" in value.error &&
    typeof value.error.message === "string"
  ) {
    return value.error.message;
  }

  return "The request could not be completed.";
}

export function decodeInlinePdf(base64: string): Uint8Array {
  if (
    base64.length > MAX_INLINE_PDF_BASE64_LENGTH ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      base64,
    )
  ) {
    throw new Error("Provide a valid base64 encoded PDF no larger than 3 MiB.");
  }

  const bytes = Buffer.from(base64, "base64");

  if (
    bytes.byteLength > MAX_INLINE_PDF_BYTES ||
    bytes.toString("base64") !== base64 ||
    !Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from("%PDF-"))
  ) {
    throw new Error("Provide a valid base64 encoded PDF no larger than 3 MiB.");
  }

  return new Uint8Array(bytes);
}

export function createDraftToolHandlers(
  context: ApiContext,
  dependencies: Partial<Dependencies> = {},
) {
  const deps = { ...productionDependencies, ...dependencies };

  return {
    async requestPdfUpload(): Promise<DraftToolResult> {
      if (
        !deps.supportsMcpDirectUploads() &&
        !isMultiDocumentEnvelopesEnabled()
      ) {
        return toolError(
          "Direct upload targets are not supported by this storage setup. Use inline PDF data up to 3 MiB.",
        );
      }

      try {
        const refused = await deps.applyUploadLimit(context, {
          key: "api-upload",
          limit: 60,
          windowMs: 10 * 60 * 1000,
        });
        if (refused) return toolError(apiMessage(await refused.json()));

        const upload = await deps.issueApiUpload(context.actor.userId, {
          apiKeyId: context.actor.apiKeyId,
        });
        return toolResult(
          upload,
          upload.method === "POST"
            ? "Upload the PDF as a multipart POST to the provided URL, including every returned form field and a file field named file, before it expires."
            : upload.requiresApiKey
              ? "PUT the PDF to the provided SignuDoc URL with the issuing API key as an Authorization bearer token."
              : `Upload the PDF with ${upload.method} to the provided URL before it expires.`,
        );
      } catch {
        return toolError(
          "Could not create an upload target. Try inline PDF data up to 3 MiB.",
        );
      }
    },

    async createEnvelopeDraft(input: unknown): Promise<DraftToolResult> {
      const parsed = draftInputSchema.safeParse(input);
      if (!parsed.success) return toolError(describeZodError(parsed.error));
      const args = parsed.data;
      const apiInputUnknown = {
        documents: args.documents,
        copyRecipients: args.copyRecipients,
        fields: args.fields,
        metadata: args.metadata,
        signers: args.signers,
        title: args.title,
      };
      const validated = apiCreateEnvelopeSchema.safeParse(apiInputUnknown);
      if (!validated.success)
        return toolError(describeZodError(validated.error));

      const appUrl = deps.resolveAppUrl();
      if (!appUrl)
        return toolError(
          "The application URL is not configured; the review link cannot be created.",
        );

      const headers = new Headers(context.request.headers);
      headers.set("idempotency-key", args.idempotencyKey);
      const idempotentContext = {
        ...context,
        request: new Request(context.request.url, { headers, method: "POST" }),
      };
      const idempotentBody = JSON.stringify({
        ...args,
        pdfBase64: args.pdfBase64 ?? undefined,
      });

      try {
        const response = await deps.runIdempotently(
          idempotentContext,
          "MCP create_envelope_draft",
          idempotentBody,
          async (remember) => {
            const create = (
              sources: DraftPdfSource | DraftPdfSource[],
              committed?: () => void,
            ) =>
              deps.createEnvelopeForApi(
                context.actor,
                validated.data,
                sources,
                deps.getDatabase(),
                {
                  onCreated: async (id) => {
                    committed?.();
                    await remember(id);
                  },
                },
              );
            const uploads =
              args.documents ??
              (args.uploadId
                ? [{ filename: args.filename!, uploadId: args.uploadId }]
                : undefined);
            const envelope = uploads
              ? await withPendingUploadSources(
                  context.actor.userId,
                  uploads.map(({ filename, uploadId }) => ({
                    filename,
                    key:
                      pendingUploadKeyFor(context.actor.userId, uploadId) ?? "",
                  })),
                  deps.createStorageService(),
                  (sources, committed) =>
                    create(args.documents ? sources : sources[0], committed),
                  {
                    read: deps.readPendingUpload,
                    release: deps.releaseUnownedUpload,
                    discard: deps.discardPendingUpload,
                  },
                )
              : await create({
                  body: decodeInlinePdf(args.pdfBase64!),
                  contentType: "application/pdf",
                  filename: args.filename!,
                });
            return { body: envelope, status: 201 };
          },
          async (envelopeId) => {
            const envelope = await deps.getApiEnvelope(
              context.actor.userId,
              envelopeId,
              undefined,
              {
                apiKeyId: context.actor.apiKeyId,
              },
            );
            return envelope
              ? { body: envelope, status: 201 }
              : {
                  body: {
                    error: {
                      message: "The saved draft could not be recovered.",
                    },
                  },
                  status: 404,
                };
          },
          [{ key: "api-envelope-create", limit: 60, windowMs: 10 * 60 * 1000 }],
        );
        const responseBody: unknown = await response.json();
        if (!response.ok) {
          return toolError(apiMessage(responseBody));
        }

        const envelope = responseBody as ApiEnvelope;
        const reviewUrl = new URL(
          `/envelopes/${encodeURIComponent(envelope.id)}`,
          appUrl,
        ).toString();
        const result = {
          draft: {
            documents: envelope.documents,
            id: envelope.id,
            status: envelope.status,
            title: envelope.title,
            signers: envelope.signers.map(({ email, name, status }) => ({
              email,
              name,
              status,
            })),
            copyRecipients: envelope.copyRecipients,
          },
          reviewUrl,
          sent: false,
        };
        return toolResult(
          result,
          `Draft created. Review it at ${reviewUrl}; it has not been sent.`,
        );
      } catch (error) {
        if (
          error instanceof EnvelopeMutationError ||
          error instanceof DocumentImportError ||
          error instanceof PendingUploadError
        ) {
          return toolError(error.message);
        }
        return toolError(
          "Could not create the draft. Retry with the same idempotency key or review drafts in the dashboard.",
        );
      }
    },
  };
}

export function registerDraftTools(
  server: McpServer,
  context: ApiContext,
  dependencies: Partial<Dependencies> = {},
) {
  const handlers = createDraftToolHandlers(context, dependencies);
  server.registerTool(
    "request_pdf_upload",
    {
      description:
        "Create a short-lived PDF upload target. Upload using the returned method, URL, and headers (PUT) or form fields (POST). When requiresApiKey is true, send the issuing key on the SignuDoc PUT. The server validates and consumes the upload once. Otherwise provide inline PDF data up to 3 MiB.",
      inputSchema: uploadInputSchema,
    },
    () => handlers.requestPdfUpload(),
  );
  server.registerTool(
    "create_envelope_draft",
    {
      description:
        "Create an unsent envelope draft for owner review. For multiple PDFs, supply ordered documents with filename and uploadId from request_pdf_upload, and set each field.documentId to its uploadId. Inline PDF data is supported for one document only.",
      inputSchema: draftInputSchema,
    },
    (input) => handlers.createEnvelopeDraft(input),
  );
}
