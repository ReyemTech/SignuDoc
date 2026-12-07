import { addAbortSignal, Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";

import { readEnv, type EnvSource } from "../../utils/env.ts";
import { requireConfigValue } from "../service-config.ts";
import { MAX_UPLOAD_SIZE_BYTES } from "../../types/domain.ts";
import {
  normalizeStorageKey,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

const SDK_MAX_ATTEMPTS = 3;
const CONDITIONAL_PUT_MAX_ATTEMPTS = 3;

type S3ClientSettings = {
  region: string;
  endpoint: string | undefined;
  forcePathStyle: boolean;
};

let sharedClient: { settingsKey: string; client: S3Client } | undefined;

function getS3Client(settings: S3ClientSettings, useSharedClient: boolean) {
  const settingsKey = useSharedClient ? JSON.stringify(settings) : undefined;
  if (settingsKey !== undefined && sharedClient?.settingsKey === settingsKey) {
    return sharedClient.client;
  }

  // The SDK resolves and refreshes credentials through its default chain.
  const client = new S3Client({
    ...settings,
    maxAttempts: SDK_MAX_ATTEMPTS,
    retryMode: "standard",
  });

  if (settingsKey !== undefined) {
    // Earlier services can still have streams in flight on the old client.
    sharedClient = { settingsKey, client };
  }

  return client;
}

function readEndpoint(env: EnvSource): string | undefined {
  const endpoint = readEnv(env, "S3_ENDPOINT");
  if (endpoint === undefined) return undefined;

  const url = URL.parse(endpoint);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "S3_ENDPOINT must be an absolute HTTP or HTTPS URL without credentials, a query, or a fragment.",
    );
  }

  return url.href;
}

function readForcePathStyle(env: EnvSource): boolean {
  const value = env.S3_FORCE_PATH_STYLE;
  if (value !== undefined && value !== "true" && value !== "false") {
    throw new Error('S3_FORCE_PATH_STYLE must be "true" or "false".');
  }

  return value === "true";
}

function isMissingKey(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    error.$metadata.httpStatusCode === 404 &&
    error.name === "NoSuchKey"
  );
}

export function createS3StorageService({
  env = process.env,
  signal,
}: { env?: EnvSource; signal?: AbortSignal } = {}): StorageService {
  const bucketName = requireConfigValue(
    "storage",
    "S3_BUCKET",
    readEnv(env, "S3_BUCKET"),
  );
  const region = requireConfigValue(
    "storage",
    "S3_REGION",
    readEnv(env, "S3_REGION"),
  );
  const client = getS3Client(
    {
      region,
      endpoint: readEndpoint(env),
      forcePathStyle: readForcePathStyle(env),
    },
    env === process.env,
  );

  async function fetchObject(key: string) {
    const normalizedKey = normalizeStorageKey(key);
    try {
      const result = await client.send(
        new GetObjectCommand({ Bucket: bucketName, Key: normalizedKey }),
        { abortSignal: signal },
      );
      if (!result.Body) {
        throw new Error("S3 returned an object without a body.");
      }

      if (signal && result.Body instanceof Readable)
        addAbortSignal(signal, result.Body);
      return { normalizedKey, result, body: result.Body };
    } catch (error) {
      if (isMissingKey(error)) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }
      throw error;
    }
  }

  return {
    async claimObject(key, generation = "1") {
      const normalizedKey = normalizeStorageKey(key);
      const command = new PutObjectCommand({
        Bucket: bucketName,
        Key: normalizedKey,
        Body: Buffer.from(generation),
        ContentType: "application/octet-stream",
        IfNoneMatch: "*",
      });

      for (let attempt = 1; ; attempt++) {
        try {
          await client.send(command, { abortSignal: signal });
          return true;
        } catch (error) {
          if (!(error instanceof S3ServiceException)) throw error;

          const status = error.$metadata.httpStatusCode;
          if (status === 412) return false;
          if (status !== 409 || attempt >= CONDITIONAL_PUT_MAX_ATTEMPTS) {
            throw error;
          }
        }
      }
    },
    async releaseClaim(key, generation) {
      try {
        const { normalizedKey, result, body } = await fetchObject(key);
        if ((await body.transformToString()) !== generation) return;
        if (!result.ETag) throw new Error("Missing upload reservation ETag.");
        await client.send(
          new DeleteObjectCommand({
            Bucket: bucketName,
            Key: normalizedKey,
            IfMatch: result.ETag,
          }),
          { abortSignal: signal },
        );
      } catch (error) {
        if (!(
          error instanceof StorageObjectNotFoundError ||
          (error instanceof S3ServiceException &&
            [404, 412].includes(error.$metadata.httpStatusCode ?? 0))
        ))
          throw error;
      }
    },
    async deleteObject(key) {
      const normalizedKey = normalizeStorageKey(key);
      try {
        await client.send(
          new DeleteObjectCommand({ Bucket: bucketName, Key: normalizedKey }),
          { abortSignal: signal },
        );
      } catch (error) {
        if (!isMissingKey(error)) throw error;
      }
    },
    async getObject(key) {
      const { normalizedKey, result, body } = await fetchObject(key);
      const bytes = await body.transformToByteArray();

      return {
        body: bytes,
        bucketName,
        contentLength: result.ContentLength ?? bytes.byteLength,
        contentType: result.ContentType,
        etag: result.ETag,
        key: normalizedKey,
      };
    },
    async getObjectStream(key) {
      const { normalizedKey, result, body } = await fetchObject(key);

      return {
        bucketName,
        contentLength: result.ContentLength,
        contentType: result.ContentType,
        key: normalizedKey,
        stream: body.transformToWebStream(),
      };
    },
    async headObject(key) {
      const normalizedKey = normalizeStorageKey(key);
      try {
        const result = await client.send(
          new HeadObjectCommand({ Bucket: bucketName, Key: normalizedKey }),
          { abortSignal: signal },
        );

        return {
          bucketName,
          contentLength: result.ContentLength,
          contentType: result.ContentType,
          etag: result.ETag,
          exists: true,
          key: normalizedKey,
        };
      } catch (error) {
        if (!isMissingKey(error)) {
          if (
            !(error instanceof S3ServiceException) ||
            error.$metadata.httpStatusCode !== 404 ||
            error.name !== "NotFound"
          ) {
            throw error;
          }

          // HEAD has no error body. The SDK's NotFound can mean the key or
          // the bucket is missing. Confirm access to the bucket first.
          await client.send(new HeadBucketCommand({ Bucket: bucketName }), {
            abortSignal: signal,
          });
        }

        return { bucketName, exists: false, key: normalizedKey };
      }
    },
    async putObject(input) {
      const normalizedKey = normalizeStorageKey(input.key);
      const abortSignal =
        input.signal && signal
          ? AbortSignal.any([signal, input.signal])
          : (input.signal ?? signal);
      const command = new PutObjectCommand({
        Bucket: bucketName,
        Key: normalizedKey,
        Body: input.body,
        ContentType: input.contentType,
        IfNoneMatch: input.keepExisting ? "*" : undefined,
      });

      for (let attempt = 1; ; attempt++) {
        try {
          await client.send(command, { abortSignal });
          break;
        } catch (error) {
          if (!input.keepExisting || !(error instanceof S3ServiceException)) {
            throw error;
          }

          const status = error.$metadata.httpStatusCode;
          if (status === 412) break;
          // Repeat the same conditional PUT if a concurrent operation raced
          // with S3's precondition check.
          if (status !== 409 || attempt >= CONDITIONAL_PUT_MAX_ATTEMPTS) {
            throw error;
          }
        }
      }

      return { bucketName, key: normalizedKey };
    },
  };
}

/** Issues a browser-compatible S3 POST policy for one pending PDF key. */
export async function createS3PresignedPost({
  env = process.env,
  expiresInSeconds,
  key,
  maxBytes = MAX_UPLOAD_SIZE_BYTES,
}: {
  env?: EnvSource;
  expiresInSeconds: number;
  key: string;
  maxBytes?: number;
}) {
  const bucketName = requireConfigValue(
    "storage",
    "S3_BUCKET",
    readEnv(env, "S3_BUCKET"),
  );
  const region = requireConfigValue(
    "storage",
    "S3_REGION",
    readEnv(env, "S3_REGION"),
  );
  const client = getS3Client(
    {
      region,
      endpoint: readEndpoint(env),
      forcePathStyle: readForcePathStyle(env),
    },
    env === process.env,
  );
  const post = await createPresignedPost(client, {
    Bucket: bucketName,
    Key: normalizeStorageKey(key),
    Expires: expiresInSeconds,
    Fields: { "Content-Type": "application/pdf" },
    Conditions: [
      ["eq", "$Content-Type", "application/pdf"],
      ["content-length-range", 1, maxBytes],
    ],
  });

  return { url: post.url, fields: post.fields };
}
