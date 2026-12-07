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
