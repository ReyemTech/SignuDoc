import {
  DownloadAccessError,
  type EnvelopeDownloadResult,
} from "./downloads.ts";
import {
  buildContentDisposition,
  createStorageService,
  StorageObjectNotFoundError,
  type StorageService,
} from "./services/storage.ts";

type CreateDownloadResponseOptions = {
  storageService?: StorageService;
  beforeSend?: () => Promise<void>;
  disposition?: "inline" | "attachment";
};

/**
 * Turns a resolved download into an HTTP response. Stored files are streamed
 * straight from storage so the function never buffers a whole PDF, which keeps
 * large files clear of serverless response-size limits.
 */
export async function createDownloadResponse(
  download:
    | EnvelopeDownloadResult
    | { key: string; fileName: string; contentType: string },
  {
    storageService,
    beforeSend,
    disposition = "attachment",
  }: CreateDownloadResponseOptions = {},
): Promise<Response> {
  const headers = new Headers({
    "cache-control": "private, no-store",
    "content-disposition": buildContentDisposition(
      download.fileName,
      disposition,
    ),
    "content-type": download.contentType,
    "x-content-type-options": "nosniff",
  });

  if ("body" in download) {
    await beforeSend?.();
    headers.set("content-length", String(download.contentLength));

    return new Response(download.body.slice().buffer as ArrayBuffer, {
      headers,
      status: 200,
    });
  }

  const object = await (storageService ?? createStorageService())
    .getObjectStream(download.key)
    .catch((error) => {
      if (error instanceof StorageObjectNotFoundError)
        throw new DownloadAccessError("This file is no longer available.", 404);
      throw error;
    });
  try {
    if (typeof object.contentLength === "number")
      headers.set("content-length", String(object.contentLength));
    await beforeSend?.();
    return new Response(object.stream, { headers, status: 200 });
  } catch (error) {
    await object.stream.cancel().catch(() => undefined);
    throw error;
  }
}
