import { apiError, apiJson } from "@/lib/api/http";
import { applyAccountLimit, handleApi } from "@/lib/api/route";
import { issueApiUpload } from "@/lib/api/uploads";
import { supportsMcpDirectUploads as supportsApiDirectUploads } from "@/lib/services/storage";

// An owned upload target for one PDF. REST and MCP share Blob and S3 targets.
export async function POST(request: Request) {
  return handleApi(
    request,
    "prepare",
    "api_upload_failure",
    async (context) => {
      if (!supportsApiDirectUploads()) {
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

      return apiJson(await issueApiUpload(context.actor.userId), {
        status: 201,
      });
    },
  );
}
