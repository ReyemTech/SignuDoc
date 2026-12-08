import { randomUUID } from "node:crypto";
import {
  releaseUnownedUpload,
  type UploadReservation,
} from "../draft-storage-recovery.ts";
import { MAX_UPLOAD_SIZE_BYTES } from "../types/domain.ts";
import { DocumentImportError } from "./document-import.ts";
import {
  StorageObjectNotFoundError,
  type StorageService,
} from "./storage/types.ts";
import { isPendingUploadKey } from "./storage-keys.ts";

// A pending upload is a PDF the browser sent straight to storage (see
// direct-upload.ts). Nothing about it is trusted. The app reads it back
// with a hard size cap, validates it like any other upload, stores its own
// copy under the envelope's key, and deletes the pending one.

export class PendingUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PendingUploadError";
  }
}

export class PendingUploadAlreadyUsedError extends PendingUploadError {
  constructor() {
    super("This upload has already been used. Request a new upload target.");
    this.name = "PendingUploadAlreadyUsedError";
  }
}

type PendingUploadInput = {
  key: string;
  storageService: StorageService;
  generation?: string;
};

/**
 * Atomically reserves an owned pending upload for one draft across all
 * consumers (including MCP and the REST uploadId path).
 */
export async function claimPendingUpload({
  key,
  storageService,
  userId,
  generation = "1",
}: PendingUploadInput & { userId: string }): Promise<{
  allowed: boolean;
  claimed: boolean;
}> {
  if (!isPendingUploadKey(key, userId)) {
    throw new PendingUploadError("Invalid upload reference.");
  }

  if (!storageService.claimObject) {
    return { allowed: true, claimed: false };
  }

  const claimed = await storageService.claimObject(
    `${key}.consumed`,
    generation,
  );
  return { allowed: claimed, claimed };
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      totalBytes += value.byteLength;

      if (totalBytes > maxBytes) {
        throw new DocumentImportError("too_large");
      }

      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);

    throw error;
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body;
}

/**
 * Reads a user's pending upload into memory. Refuses a key that is not in
 * that user's pending folder, and stops reading at the upload size limit
 * whatever size the storage reports.
 */
export async function readPendingUpload({
  key,
  maxBytes = MAX_UPLOAD_SIZE_BYTES,
  storageService,
  userId,
}: PendingUploadInput & {
  maxBytes?: number;
  userId: string;
}): Promise<Uint8Array> {
  if (!isPendingUploadKey(key, userId)) {
    throw new PendingUploadError("Invalid upload reference.");
  }

  try {
    const object = await storageService.getObjectStream(key);

    if (object.contentLength !== undefined && object.contentLength > maxBytes) {
      await object.stream.cancel().catch(() => undefined);

      throw new DocumentImportError("too_large");
    }

    return await readStreamWithLimit(object.stream, maxBytes);
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      throw new PendingUploadError(
        "The uploaded file was not found. Please upload it again.",
      );
    }

    throw error;
  }
}

/**
 * Deletes a pending upload once it has been dealt with. Never throws: one
 * that cannot be deleted now is removed by the storage's own expiry.
 */
export async function discardPendingUpload({
  key,
  storageService,
}: PendingUploadInput): Promise<void> {
  try {
    await storageService.deleteObject(key);
  } catch (error) {
    console.warn("Could not delete a pending upload.", error);
  }
}

// Read one PDF at a time during import. Only this attempt may release its
// reservations. Once a draft is committed its claims survive a failed reply.
export async function withPendingUploadSources<T>(
  userId: string,
  uploads: { key: string; filename: string }[],
  storageService: StorageService,
  run: (
    sources: {
      reservation?: UploadReservation;
      body: () => Promise<Uint8Array>;
      contentType: string;
      filename: string;
    }[],
    committed: () => void,
  ) => Promise<T>,
  {
    read = readPendingUpload,
    release = releaseUnownedUpload,
    discard = discardPendingUpload,
    discardAfterFailure,
  }: {
    read?: typeof readPendingUpload;
    release?: typeof releaseUnownedUpload;
    discard?: typeof discardPendingUpload;
    discardAfterFailure?: (error: unknown) => boolean;
  } = {},
): Promise<T> {
  if (
    uploads.some(({ key }) => !isPendingUploadKey(key, userId)) ||
    new Set(uploads.map(({ key }) => key)).size !== uploads.length
  ) {
    throw new PendingUploadError("Invalid or duplicate upload reference.");
  }
  const reservations = uploads.map(({ key, filename }) => ({
    key,
    filename,
    acquired: false,
    reservation: storageService.claimObject
      ? { marker: key + ".consumed", generation: randomUUID() }
      : undefined,
  }));
  let committed = false;
  let discardFailed = false;
  const sources = reservations.map((upload) => ({
    filename: upload.filename,
    reservation: upload.reservation,
    contentType: "application/pdf",
    body: async () => {
      const claim = await claimPendingUpload({
        key: upload.key,
        generation: upload.reservation?.generation,
        storageService,
        userId,
      });
      if (!claim.allowed) throw new PendingUploadAlreadyUsedError();
      upload.acquired = true;
      return read({ key: upload.key, storageService, userId });
    },
  }));
  try {
    const result = await run(sources, () => {
      committed = true;
    });
    committed = true;
    return result;
  } catch (error) {
    discardFailed = discardAfterFailure?.(error) ?? false;
    throw error;
  } finally {
    const results = await Promise.allSettled(
      reservations.map(async ({ key, acquired, reservation }) => {
        if (acquired && (committed || discardFailed))
          await discard({ key, storageService });
        if (!committed && reservation)
          await release(reservation, storageService);
      }),
    );
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  }
}
