import assert from "node:assert/strict";
import { test } from "node:test";

import { issueApiUpload, pendingUploadKeyFor } from "./uploads.ts";

const USER = "4f7d0a9e-0d0b-4a43-9b8a-1f1d7e8f2a10";

test("an upload goes to the account's own pending folder, PDFs only", async () => {
  const issued: unknown[] = [];
  const presigned: unknown[] = [];
  const upload = await issueApiUpload(USER, {
    env: { STORAGE_DRIVER: "blob" },
    issueToken: async (options) => {
      issued.push(options);
      return { clientSigningToken: "c", delegationToken: "d" } as never;
    },
    now: Date.UTC(2026, 10, 17, 12),
    presign: (async (_token: unknown, options: unknown) => {
      presigned.push(options);
      return { presignedUrl: "https://blob.example/upload?sig=1" };
    }) as never,
  });

  assert.equal(upload.method, "PUT");
  assert.equal(upload.url, "https://blob.example/upload?sig=1");
  assert.equal(upload.expiresAt, "2026-11-17T12:10:00.000Z");
  assert.equal(
    pendingUploadKeyFor(USER, upload.uploadId),
    `uploads/${USER}/${upload.uploadId}.pdf`,
  );
  assert.deepEqual(
    (issued[0] as { allowedContentTypes: string[] }).allowedContentTypes,
    ["application/pdf"],
  );
  assert.equal((presigned[0] as { access: string }).access, "private");
  assert.equal(
    (presigned[0] as { allowOverwrite: boolean }).allowOverwrite,
    false,
  );
});

test("an upload id that is not ours does not name a file", () => {
  assert.equal(pendingUploadKeyFor(USER, "../../etc/passwd"), null);
  assert.equal(pendingUploadKeyFor(USER, "not-a-uuid"), null);
});

test("S3 upload targets return a POST form and a unique user-scoped key", async () => {
  const requests: unknown[] = [];
  const now = Date.now();
  const upload = await issueApiUpload(USER, {
    env: {
      STORAGE_DRIVER: "s3",
      S3_BUCKET: "documents",
      S3_REGION: "us-east-1",
    },
    now,
    presignS3Post: async (options) => {
      requests.push(options);
      return {
        url: "https://s3.example.test/documents",
        fields: {
          key: options.key,
          "Content-Type": "application/pdf",
          policy: "signed-policy",
        },
      };
    },
  });

  assert.equal(upload.method, "POST");
  assert.ok("fields" in upload);
  assert.equal(upload.url, "https://s3.example.test/documents");
  assert.equal(upload.expiresAt, new Date(now + 10 * 60 * 1000).toISOString());
  assert.equal(upload.fields["Content-Type"], "application/pdf");
  assert.equal("headers" in upload, false);
  assert.equal(upload.fields.key, `uploads/${USER}/${upload.uploadId}.pdf`);
  assert.equal(upload.maxBytes, 20 * 1024 * 1024);
  assert.equal(requests.length, 1);
  const request = requests[0] as {
    env: { S3_BUCKET: string; S3_REGION: string; STORAGE_DRIVER: string };
    expiresInSeconds: number;
    key: string;
    maxBytes: number;
  };
  assert.deepEqual(request.env, {
    STORAGE_DRIVER: "s3",
    S3_BUCKET: "documents",
    S3_REGION: "us-east-1",
  });
  assert.equal(request.expiresInSeconds, 600);
  assert.equal(request.key, upload.fields.key);
  assert.equal(request.maxBytes, 20 * 1024 * 1024);
});

test("a local upload target is scoped to its issuing key and expires in ten minutes", async () => {
  const { isLocalUploadTargetValid } = await import("./uploads.ts");
  const env = {
    STORAGE_DRIVER: "local",
    APP_URL: "http://example.test",
    MULTI_DOCUMENT_ENVELOPES_ENABLED: "true",
    BETTER_AUTH_SECRET: "test-local-secret-long-enough-for-tests",
  };
  const now = Date.now();
  const target = await issueApiUpload(USER, { env, apiKeyId: "key1", now });
  const url = new URL(target.url);
  assert.equal(url.pathname, "/api/v1/uploads");
  assert.equal(isLocalUploadTargetValid(url, USER, "key1", env, now), true);
  assert.equal(isLocalUploadTargetValid(url, USER, "key2", env, now), false);
  assert.equal(
    isLocalUploadTargetValid(url, USER, "key1", env, now + 601000),
    false,
  );
});
