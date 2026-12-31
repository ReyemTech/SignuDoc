import { Readable } from "node:stream";

import type { TokenCredential } from "@azure/identity";
import type { ContainerClient } from "@azure/storage-blob";

import { readEnv, type EnvSource } from "../../utils/env.ts";
import { ServiceConfigurationError } from "../service-config.ts";
import {
  normalizeStorageKey,
  type StorageObjectHead,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

// Azure Blob Storage (STORAGE_DRIVER=azure), in a private container: nothing
// in it has a public URL, and every read goes through the app, which checks
// who is asking first.
//
// Credentials, in this order:
// - AZURE_STORAGE_CONNECTION_STRING, for Azurite in development;
// - otherwise AZURE_STORAGE_ACCOUNT_URL with Microsoft Entra ID. With
//   AZURE_CLIENT_ID alone, that is the user-assigned managed identity with
//   that client ID, and nothing else. Otherwise DefaultAzureCredential: a
//   system-assigned managed identity or workload identity on Azure, or
//   `az login` locally (AZURE_TOKEN_CREDENTIALS=prod leaves out the developer
//   sign-ins). The identity needs "Storage Blob Data Contributor" on the
//   container.
//
// AZURE_STORAGE_CONTAINER names the container (default "signudoc").
//
// The Azure SDKs are loaded on first use, so installs on another driver
// never load them.

const DEFAULT_CONTAINER_NAME = "signudoc";

/**
 * The part of the SDK's ContainerClient this driver uses, so tests can put a
 * fake in its place.
 */
export type AzureContainerClient = Pick<
  ContainerClient,
  "containerName" | "getBlockBlobClient"
>;

type AzureStorageSettings = {
  accountUrl?: string;
  connectionString?: string;
  containerName: string;
  /** Set when AZURE_CLIENT_ID names a user-assigned managed identity. */
  managedIdentityClientId?: string;
};

function readAzureStorageSettings(env: EnvSource): AzureStorageSettings {
  const containerName =
    readEnv(env, "AZURE_STORAGE_CONTAINER") ?? DEFAULT_CONTAINER_NAME;
  const connectionString = readEnv(env, "AZURE_STORAGE_CONNECTION_STRING");

  if (connectionString) {
    return { connectionString, containerName };
  }

  const accountUrl = readEnv(env, "AZURE_STORAGE_ACCOUNT_URL");

  if (!accountUrl) {
    throw new ServiceConfigurationError("storage", [
      "AZURE_STORAGE_ACCOUNT_URL",
    ]);
  }

  // With a tenant as well, AZURE_CLIENT_ID belongs to a service principal or
  // a workload identity, which DefaultAzureCredential handles.
  const clientId = readEnv(env, "AZURE_CLIENT_ID");
  const managedIdentityClientId =
    clientId && !readEnv(env, "AZURE_TENANT_ID") ? clientId : undefined;

  return { accountUrl, containerName, managedIdentityClientId };
}

async function createCredential(
  settings: AzureStorageSettings,
): Promise<TokenCredential> {
  const { DefaultAzureCredential, ManagedIdentityCredential } =
    await import("@azure/identity");

  return settings.managedIdentityClientId
    ? new ManagedIdentityCredential({
        clientId: settings.managedIdentityClientId,
      })
    : new DefaultAzureCredential();
}

async function createContainerClient(
  settings: AzureStorageSettings,
): Promise<AzureContainerClient> {
  const { BlobServiceClient } = await import("@azure/storage-blob");
  const service = settings.connectionString
    ? BlobServiceClient.fromConnectionString(settings.connectionString)
    : new BlobServiceClient(
        settings.accountUrl!,
        await createCredential(settings),
      );

  return service.getContainerClient(settings.containerName);
}

// createStorageService() runs once per request, so one client (and its
// credential, with its token cache) is kept per configuration.
const containerClients = new Map<string, Promise<AzureContainerClient>>();

/** The shared container client for this configuration. */
export function getAzureContainerClient(
  env: EnvSource = process.env,
): Promise<AzureContainerClient> {
  const settings = readAzureStorageSettings(env);
  const cacheKey = JSON.stringify([
    settings.connectionString ?? null,
    settings.accountUrl ?? null,
    settings.containerName,
    settings.managedIdentityClientId ?? null,
  ]);
  let client = containerClients.get(cacheKey);

  if (!client) {
    client = createContainerClient(settings);
    containerClients.set(cacheKey, client);
    // A failed load is tried again on the next call.
    client.catch(() => containerClients.delete(cacheKey));
  }

  return client;
}

function errorDetails(error: unknown): {
  errorCode?: string;
  statusCode?: number;
} {
  const candidate = error as {
    code?: unknown;
    details?: { errorCode?: unknown };
    statusCode?: unknown;
  } | null;
  const errorCode = candidate?.details?.errorCode ?? candidate?.code;

  return {
    errorCode: typeof errorCode === "string" ? errorCode : undefined,
    statusCode:
      typeof candidate?.statusCode === "number"
        ? candidate.statusCode
        : undefined,
  };
}

/**
 * True when the blob itself is missing. A missing container is a setup
 * mistake, not a missing document, so it is reported as such instead.
 */
function isBlobNotFound(error: unknown, containerName: string): boolean {
  const { errorCode, statusCode } = errorDetails(error);

  if (statusCode !== 404) {
    return false;
  }

  if (errorCode === "ContainerNotFound") {
    throw new Error(
      `The Azure storage container "${containerName}" does not exist. Create it, or set AZURE_STORAGE_CONTAINER to the right name.`,
      { cause: error },
    );
  }

  return true;
}

type CreateAzureStorageServiceOptions = {
  client?: AzureContainerClient;
  env?: EnvSource;
};

export function createAzureStorageService({
  client,
  env = process.env,
}: CreateAzureStorageServiceOptions = {}): StorageService {
  // Checked here, so a missing setting shows up when the service is made.
  const containerName =
    client?.containerName ?? readAzureStorageSettings(env).containerName;
  const bucketName = containerName;
  const loadContainer = client
    ? () => Promise.resolve(client)
    : () => getAzureContainerClient(env);

  async function blobFor(key: string) {
    const normalizedKey = normalizeStorageKey(key);
    const container = await loadContainer();

    return { blob: container.getBlockBlobClient(normalizedKey), normalizedKey };
  }

  async function headObject(key: string): Promise<StorageObjectHead> {
    const { blob, normalizedKey } = await blobFor(key);

    try {
      const properties = await blob.getProperties();

      return {
        bucketName,
        contentLength: properties.contentLength,
        contentType: properties.contentType,
        etag: properties.etag,
        exists: true,
        key: normalizedKey,
      };
    } catch (error) {
      if (isBlobNotFound(error, containerName)) {
        return { bucketName, exists: false, key: normalizedKey };
      }

      throw error;
    }
  }

  async function download(key: string) {
    const { blob, normalizedKey } = await blobFor(key);

    try {
      return { normalizedKey, response: await blob.download() };
    } catch (error) {
      if (isBlobNotFound(error, containerName)) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      throw error;
    }
  }

  return {
    async deleteObject(key) {
      // Like the other drivers, deleting what is not there is not an error.
      // A missing container still is.
      const { blob } = await blobFor(key);

      await blob.deleteIfExists({ deleteSnapshots: "include" });
    },
    async getObject(key) {
      const { normalizedKey, response } = await download(key);
      const stream = response.readableStreamBody;
      const chunks: Buffer[] = [];

      if (stream) {
        for await (const chunk of stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      }

      const body = new Uint8Array(Buffer.concat(chunks));

      return {
        body,
        bucketName,
        contentLength: body.byteLength,
        contentType: response.contentType,
        etag: response.etag,
        key: normalizedKey,
      };
    },
    async getObjectStream(key) {
      const { normalizedKey, response } = await download(key);
      const nodeStream = response.readableStreamBody;
      const stream = nodeStream
        ? (Readable.toWeb(
            Readable.from(nodeStream),
          ) as ReadableStream<Uint8Array>)
        : new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          });

      return {
        bucketName,
        contentLength: response.contentLength,
        contentType: response.contentType,
        key: normalizedKey,
        stream,
      };
    },
    headObject,
    async putObject(input) {
      const { blob, normalizedKey } = await blobFor(input.key);

      try {
        await blob.uploadData(
          Buffer.from(
            input.body.buffer,
            input.body.byteOffset,
            input.body.byteLength,
          ),
          {
            blobHTTPHeaders: { blobContentType: input.contentType },
            // Azure itself refuses the second write when the caller asked
            // for what is there to be kept, so of two writers that arrive
            // together exactly one is kept.
            ...(input.keepExisting ? { conditions: { ifNoneMatch: "*" } } : {}),
          },
        );
      } catch (error) {
        const { statusCode } = errorDetails(error);

        // 409 (BlobAlreadyExists) or 412 (condition not met) usually mean
        // something is already stored under the key, which is what
        // keepExisting asks for. Other conflicts (a lease, a container being
        // deleted) share those codes, so only a blob that is really there
        // turns the error into success.
        if (
          !input.keepExisting ||
          (statusCode !== 409 && statusCode !== 412) ||
          !(await headObject(normalizedKey)).exists
        ) {
          throw error;
        }
      }

      return { bucketName, key: normalizedKey };
    },
  };
}
