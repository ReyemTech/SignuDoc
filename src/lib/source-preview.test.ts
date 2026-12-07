import assert from "node:assert/strict";
import { test } from "node:test";
import { createDownloadResponse } from "./download-response.ts";
import type { StorageService } from "./services/storage.ts";

test("source previews stream from storage with the inline disposition", async () => {
  const bytes = new Uint8Array([37, 80, 68, 70]);
  const preview = {
    key: "source",
    fileName: "preview.pdf",
    contentType: "application/pdf",
  };
  const storageService = {
    getObjectStream: async () => ({
      stream: new Response(bytes).body!,
      contentLength: 4,
    }),
  } as unknown as StorageService;
  const result = await createDownloadResponse(preview, {
    storageService,
    disposition: "inline",
  });
  assert.match(result.headers.get("content-disposition")!, /^inline/);
  assert.equal(result.headers.get("content-length"), "4");
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test("a failed preview evidence write cancels the already-open storage stream", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    cancel: () => {
      cancelled = true;
    },
  });
  const storageService = {
    getObjectStream: async () => ({ stream }),
  } as unknown as StorageService;
  await assert.rejects(
    createDownloadResponse(
      { key: "source", fileName: "source.pdf", contentType: "application/pdf" },
      {
        storageService,
        disposition: "inline",
        beforeSend: async () => {
          throw new Error("evidence unavailable");
        },
      },
    ),
    /evidence unavailable/,
  );
  assert.equal(cancelled, true);
});

test("missing source files fail before recording preview evidence", async () => {
  const { StorageObjectNotFoundError } = await import("./services/storage.ts");
  const storageService = {
    getObjectStream: async () => {
      throw new StorageObjectNotFoundError("missing");
    },
  } as unknown as StorageService;
  let calls = 0;
  await assert.rejects(
    createDownloadResponse(
      { key: "missing", fileName: "file.pdf", contentType: "application/pdf" },
      {
        storageService,
        beforeSend: async () => {
          calls++;
        },
      },
    ),
    /no longer available/,
  );
  assert.equal(calls, 0);
});
