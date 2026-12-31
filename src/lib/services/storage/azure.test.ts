import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import { ServiceConfigurationError } from "../service-config.ts";
import {
  type AzureContainerClient,
  createAzureStorageService,
  getAzureContainerClient,
} from "./azure.ts";
import { resolveStorageDriver, supportsDirectUploads } from "./driver.ts";
import { StorageObjectNotFoundError } from "./types.ts";

type StoredBlob = { body: Buffer; contentType: string };

function restError(statusCode: number) {
  return Object.assign(new Error(`status ${String(statusCode)}`), {
    statusCode,
  });
}

// An in-memory stand-in for the SDK's ContainerClient.
function createFakeContainer() {
  const blobs = new Map<string, StoredBlob>();
  const uploads: Array<{ key: string; options: unknown }> = [];

  const container = {
    containerName: "signudoc",
    getBlockBlobClient(key: string) {
      return {
        async deleteIfExists() {
          return { succeeded: blobs.delete(key) };
        },
        async download() {
          const blob = blobs.get(key);

          if (!blob) {
            throw restError(404);
          }

          return {
            contentLength: blob.body.byteLength,
            contentType: blob.contentType,
            etag: '"etag"',
            readableStreamBody: Readable.from([blob.body]),
          };
        },
        async getProperties() {
          const blob = blobs.get(key);

          if (!blob) {
            throw restError(404);
          }

          return {
            contentLength: blob.body.byteLength,
            contentType: blob.contentType,
            etag: '"etag"',
          };
        },
        async uploadData(
          data: Buffer,
          options: {
            blobHTTPHeaders: { blobContentType: string };
            conditions?: { ifNoneMatch?: string };
          },
        ) {
          uploads.push({ key, options });

          if (options.conditions?.ifNoneMatch === "*" && blobs.has(key)) {
            throw restError(409);
          }

          blobs.set(key, {
            body: Buffer.from(data),
            contentType: options.blobHTTPHeaders.blobContentType,
          });

          return {};
        },
      };
    },
  } as unknown as AzureContainerClient;

  return { blobs, container, uploads };
}

test("STORAGE_DRIVER=azure picks Azure Blob Storage", () => {
  assert.equal(resolveStorageDriver({ STORAGE_DRIVER: "azure" }), "azure");
  assert.equal(
    supportsDirectUploads({ STORAGE_DRIVER: "azure" }),
    false,
    "uploads go through the app, which checks who is asking",
  );
});

test("Azure settings alone never switch the store", () => {
  const azure = {
    AZURE_STORAGE_ACCOUNT_URL: "https://acct.blob.core.windows.net",
    AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
  };

  assert.equal(resolveStorageDriver(azure), "local");
  assert.equal(
    resolveStorageDriver({
      ...azure,
      BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_x",
    }),
    "blob",
  );
  assert.equal(resolveStorageDriver({ ...azure, VERCEL: "1" }), "blob");
});

test("the Azure driver names the missing setting", () => {
  assert.throws(
    () => createAzureStorageService({ env: {} }),
    ServiceConfigurationError,
  );
});

test("objects round-trip with their content type", async () => {
  const { container } = createFakeContainer();
  const storage = createAzureStorageService({ client: container, env: {} });
  const body = new TextEncoder().encode("%PDF-1.7 hello");

  const ref = await storage.putObject({
    body,
    contentType: "application/pdf",
    key: "/envelopes/a/source.pdf",
  });

  assert.deepEqual(ref, {
    bucketName: "signudoc",
    key: "envelopes/a/source.pdf",
  });

  const object = await storage.getObject("envelopes/a/source.pdf");
  assert.deepEqual([...object.body], [...body]);
  assert.equal(object.contentType, "application/pdf");

  const streamed = await storage.getObjectStream("envelopes/a/source.pdf");
  const streamedBody = new Uint8Array(
    await new Response(streamed.stream).arrayBuffer(),
  );
  assert.deepEqual([...streamedBody], [...body]);
  assert.equal(streamed.contentLength, body.byteLength);

  const head = await storage.headObject("envelopes/a/source.pdf");
  assert.equal(head.exists, true);
  assert.equal(head.contentLength, body.byteLength);
});

test("missing objects are reported as such", async () => {
  const { container } = createFakeContainer();
  const storage = createAzureStorageService({ client: container, env: {} });

  assert.equal((await storage.headObject("nope.pdf")).exists, false);
  await assert.rejects(
    () => storage.getObject("nope.pdf"),
    StorageObjectNotFoundError,
  );
  await assert.rejects(
    () => storage.getObjectStream("nope.pdf"),
    StorageObjectNotFoundError,
  );
  // Deleting what is not there is not an error.
  await storage.deleteObject("nope.pdf");
});

test("keepExisting leaves the first write in place", async () => {
  const { blobs, container, uploads } = createFakeContainer();
  const storage = createAzureStorageService({ client: container, env: {} });

  await storage.putObject({
    body: new TextEncoder().encode("first"),
    contentType: "application/pdf",
    key: "signed.pdf",
    keepExisting: true,
  });
  await storage.putObject({
    body: new TextEncoder().encode("second"),
    contentType: "application/pdf",
    key: "signed.pdf",
    keepExisting: true,
  });

  assert.equal(blobs.get("signed.pdf")?.body.toString(), "first");
  assert.deepEqual(
    (uploads[1]?.options as { conditions?: unknown }).conditions,
    { ifNoneMatch: "*" },
  );
});

test("a write without keepExisting replaces the object", async () => {
  const { blobs, container } = createFakeContainer();
  const storage = createAzureStorageService({ client: container, env: {} });

  for (const text of ["first", "second"]) {
    await storage.putObject({
      body: new TextEncoder().encode(text),
      contentType: "application/pdf",
      key: "draft.pdf",
    });
  }

  assert.equal(blobs.get("draft.pdf")?.body.toString(), "second");
});

test("other upload failures are not swallowed by keepExisting", async () => {
  const { container } = createFakeContainer();
  const failing = {
    containerName: container.containerName,
    getBlockBlobClient: (key: string) => ({
      ...container.getBlockBlobClient(key),
      async uploadData() {
        throw restError(403);
      },
    }),
  } as unknown as AzureContainerClient;
  const storage = createAzureStorageService({ client: failing, env: {} });

  await assert.rejects(() =>
    storage.putObject({
      body: new Uint8Array([1]),
      contentType: "application/pdf",
      key: "x.pdf",
      keepExisting: true,
    }),
  );
});

test("deleted objects are gone", async () => {
  const { container } = createFakeContainer();
  const storage = createAzureStorageService({ client: container, env: {} });

  await storage.putObject({
    body: new Uint8Array([1, 2, 3]),
    contentType: "application/octet-stream",
    key: "tmp/x",
  });
  await storage.deleteObject("tmp/x");

  assert.equal((await storage.headObject("tmp/x")).exists, false);
});

test("a conflict is only taken as 'already stored' when the blob exists", async () => {
  const { container } = createFakeContainer();
  // A 409 for another reason (a lease, a container being deleted) while
  // nothing is stored under the key.
  const conflicting = {
    containerName: container.containerName,
    getBlockBlobClient: (key: string) => ({
      ...container.getBlockBlobClient(key),
      async uploadData() {
        throw restError(409);
      },
    }),
  } as unknown as AzureContainerClient;
  const storage = createAzureStorageService({ client: conflicting, env: {} });

  await assert.rejects(
    () =>
      storage.putObject({
        body: new Uint8Array([1]),
        contentType: "image/png",
        key: "thumbnails/a.png",
        keepExisting: true,
      }),
    /status 409/,
  );
});

test("a missing container is reported as a setup mistake, not a missing file", async () => {
  const containerMissing = Object.assign(new Error("ContainerNotFound"), {
    details: { errorCode: "ContainerNotFound" },
    statusCode: 404,
  });
  const failing = {
    containerName: "signudco",
    getBlockBlobClient: () => ({
      async download() {
        throw containerMissing;
      },
      async getProperties() {
        throw containerMissing;
      },
    }),
  } as unknown as AzureContainerClient;
  const storage = createAzureStorageService({ client: failing, env: {} });

  await assert.rejects(
    () => storage.headObject("a.pdf"),
    /container "signudco" does not exist/,
  );
  await assert.rejects(
    () => storage.getObject("a.pdf"),
    /container "signudco" does not exist/,
  );
});

test("one container client is kept per configuration", async () => {
  // Azurite's well-known development connection string; nothing is sent.
  const env = {
    AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
  };

  const first = await getAzureContainerClient(env);

  assert.equal(await getAzureContainerClient({ ...env }), first);
  assert.equal(first.containerName, "signudoc");

  const other = await getAzureContainerClient({
    ...env,
    AZURE_STORAGE_CONTAINER: "other",
  });

  assert.notEqual(other, first);
  assert.equal(other.containerName, "other");
});
