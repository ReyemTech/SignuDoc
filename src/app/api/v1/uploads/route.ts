import { apiError, apiJson } from "@/lib/api/http";
import { applyAccountLimit, handleApi } from "@/lib/api/route";
import { readBodyWithin } from "@/lib/api/body";
import { MAX_UPLOAD_SIZE_BYTES } from "@/lib/types/domain";
import { isMultiDocumentEnvelopesEnabled } from "@/lib/multi-document-config";
import {
  importPdfDocument,
  DocumentImportError,
} from "@/lib/services/document-import";
import {
  issueApiUpload,
  isLocalUploadTargetValid,
  pendingUploadKeyFor,
} from "@/lib/api/uploads";
import {
  createStorageService,
  resolveStorageDriver,
  supportsMcpDirectUploads as supportsApiDirectUploads,
} from "@/lib/services/storage";

// An owned upload target for one PDF. REST and MCP share Blob and S3 targets.
export async function POST(request: Request) {
  return handleApi(
    request,
    "prepare",
    "api_upload_failure",
    async (context) => {
      if (!supportsApiDirectUploads() && !isMultiDocumentEnvelopesEnabled()) {
        return apiError(
          404,
          "not_found",
          "This install keeps files on its own disk, so send the PDF in the create request instead.",
        );
      }

      const limited = await applyAccountLimit(context, {
        key: "api-upload",
        limit: 60,
        windowMs: 10 * 60 * 1000,
      });

      if (limited) {
        return limited;
      }

      return apiJson(
        await issueApiUpload(context.actor.userId, {
          apiKeyId: context.actor.apiKeyId,
        }),
        {
          status: 201,
        },
      );
    },
  );
}

export async function PUT(request: Request) {
  return handleApi(
    request,
    "prepare",
    "api_upload_failure",
    async (context) => {
      if (
        resolveStorageDriver() !== "local" ||
        !isMultiDocumentEnvelopesEnabled()
      )
        return apiError(
          404,
          "not_found",
          "Local upload targets are unavailable.",
        );
      const url = new URL(request.url);
      if (
        !isLocalUploadTargetValid(
          url,
          context.actor.userId,
          context.actor.apiKeyId,
        )
      )
        return apiError(
          403,
          "forbidden",
          "This upload target has expired or belongs to a different key.",
        );
      const limited = await applyAccountLimit(context, {
        key: "api-upload-body",
        limit: 60,
        windowMs: 600000,
      });
      if (limited) return limited;
      if (
        request.headers
          .get("content-type")
          ?.split(";")[0]
          .trim()
          .toLowerCase() !== "application/pdf"
      )
        return apiError(
          400,
          "invalid_request",
          "Use application/pdf for the upload.",
        );
      const body = await readBodyWithin(request, MAX_UPLOAD_SIZE_BYTES);
      if (!body)
        return apiError(
          413,
          "payload_too_large",
          "This PDF exceeds the 20 MiB limit.",
        );
      try {
        await importPdfDocument({
          filename: "upload.pdf",
          contentType: "application/pdf",
          body,
        });
      } catch (error) {
        if (error instanceof DocumentImportError)
          return apiError(400, "invalid_request", error.message);
        throw error;
      }
      const key = pendingUploadKeyFor(
        context.actor.userId,
        url.searchParams.get("uploadId")!,
      )!;
      await createStorageService().putObject({
        key,
        contentType: "application/pdf",
        body,
        keepExisting: true,
      });
      return apiJson(
        { uploadId: url.searchParams.get("uploadId") },
        { status: 201 },
      );
    },
  );
}
