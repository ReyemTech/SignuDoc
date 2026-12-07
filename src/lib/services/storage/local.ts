import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import {
  isPendingUploadKey,
  parseFinalizationAttemptKey,
} from "../storage-keys.ts";
import { type EnvSource, readEnv } from "../../utils/env.ts";
import {
  normalizeStorageKey,
  StorageObjectNotFoundError,
  type StorageService,
} from "./types.ts";

// Filesystem storage for local development, the end-to-end test, and
// self-hosted installs that run on a machine with a persistent disk.
// It cannot work on Vercel, where the filesystem is read-only and ephemeral.

const LOCAL_BUCKET_NAME = "local";
const DEFAULT_LOCAL_STORAGE_DIR = ".data/storage";
const METADATA_SUFFIX = ".meta.json";

let warnedAboutEmptyDirectory = false;

type CreateLocalStorageServiceOptions = {
  env?: EnvSource;
  signal?: AbortSignal;
  rootDir?: string;
};

type LocalObjectMetadata = {
  contentType?: string;
};

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

// Writes to a temporary name and renames it into place, so a reader never
// sees a half-written file.
async function writeFileAtomically(
  filePath: string,
  data: Uint8Array | string,
  signal?: AbortSignal,
) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;

  try {
    await writeFile(temporaryPath, data, { signal });
    signal?.throwIfAborted();
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });

    throw error;
  }
}

// Writes the file only if there is none. A hard link cannot replace a file
// that is there, and the file it makes is whole from its first moment, so of
// two writers that arrive together exactly one is kept.
async function writeFileIfAbsent(
  filePath: string,
  data: Uint8Array | string,
  signal?: AbortSignal,
) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;

  try {
    await writeFile(temporaryPath, data, { signal });
    signal?.throwIfAborted();
    await link(temporaryPath, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

// A killed atomic write can leave either its data or its metadata staging
// file. A retired lease owns these names exclusively. Never scan the
// mutable folders used by ordinary local uploads or remove a sibling's file.
async function removeAttemptStaging(objectPath: string) {
  const directory = path.dirname(objectPath);
  const prefix = path.basename(objectPath) + ".";
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw error;
  }
  const stagingSuffix =
    /^(?:meta\.json\.)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/;
  for (const entry of entries) {
    if (
      entry.startsWith(prefix) &&
      stagingSuffix.test(entry.slice(prefix.length))
    )
      await rm(path.join(directory, entry), { force: true });
  }
}

export function createLocalStorageService({
  env = process.env,
  signal,
  rootDir,
}: CreateLocalStorageServiceOptions = {}): StorageService {
  if (env.VERCEL === "1") {
    throw new Error(
      "STORAGE_DRIVER=local cannot be used on Vercel. Connect a Vercel Blob store instead.",
    );
  }

  // An empty STORAGE_LOCAL_DIR counts as not set. Earlier versions took it
  // to mean the working directory itself. Said once per process.
  if (
    !warnedAboutEmptyDirectory &&
    rootDir === undefined &&
    env.STORAGE_LOCAL_DIR?.trim() === ""
  ) {
    warnedAboutEmptyDirectory = true;
    console.warn(
      `[storage] STORAGE_LOCAL_DIR is empty, so files are kept in ${DEFAULT_LOCAL_STORAGE_DIR}. Earlier versions kept them in the working directory: move them, or set STORAGE_LOCAL_DIR to that folder.`,
    );
  }

  // The comment stops Turbopack from tracing the whole project into the
  // server bundle because of a path it cannot analyse.
  const resolvedRootDir = path.resolve(
    /*turbopackIgnore: true*/ rootDir ??
      readEnv(env, "STORAGE_LOCAL_DIR") ??
      DEFAULT_LOCAL_STORAGE_DIR,
  );

  function resolveObjectPath(key: string) {
    signal?.throwIfAborted();
    const normalizedKey = normalizeStorageKey(key);
    const objectPath = path.join(
      /*turbopackIgnore: true*/ resolvedRootDir,
      ...normalizedKey.split("/"),
    );

    return { normalizedKey, objectPath };
  }

  async function readMetadata(
    objectPath: string,
  ): Promise<LocalObjectMetadata> {
    try {
      return JSON.parse(
        await readFile(`${objectPath}${METADATA_SUFFIX}`, "utf8"),
      ) as LocalObjectMetadata;
    } catch {
      return {};
    }
  }

  async function statObject(objectPath: string) {
    try {
      const stats = await stat(objectPath);

      return stats.isFile() ? stats : null;
    } catch (error) {
      if (isMissingFileError(error)) {
        return null;
      }

      throw error;
    }
  }

  return {
    async claimObject(key) {
      const { objectPath } = resolveObjectPath(key);
      await mkdir(path.dirname(objectPath), { recursive: true });
      try {
        await writeFile(objectPath, "1", { flag: "wx", signal });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    },
    async pruneExpiredUploads() {
      const uploads = path.join(resolvedRootDir, "uploads");
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      const owners = await readdir(uploads, { withFileTypes: true }).catch(
        (error) => {
          if (isMissingFileError(error)) return [];
          throw error;
        },
      );
      for (const owner of owners) {
        if (!owner.isDirectory()) continue;
        const folder = path.join(uploads, owner.name);
        for (const entry of await readdir(folder, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const key = `uploads/${owner.name}/${entry.name.replace(/(?:\.consumed|\.meta\.json)$/, "")}`;
          if (!isPendingUploadKey(key, owner.name)) continue;
          const file = path.join(folder, entry.name);
          const info = await statObject(file);
          if (info && info.mtimeMs < cutoff) await rm(file, { force: true });
        }
      }
    },
    async deleteObject(key) {
      const { normalizedKey, objectPath } = resolveObjectPath(key);
      if (parseFinalizationAttemptKey(normalizedKey))
        await removeAttemptStaging(objectPath);

      await Promise.all([
        rm(objectPath, { force: true }),
        rm(`${objectPath}${METADATA_SUFFIX}`, { force: true }),
      ]);
    },
    async getObject(key) {
      const { normalizedKey, objectPath } = resolveObjectPath(key);

      try {
        const [body, metadata] = await Promise.all([
          readFile(objectPath, { signal }),
          readMetadata(objectPath),
        ]);

        return {
          body: new Uint8Array(body),
          bucketName: LOCAL_BUCKET_NAME,
          contentLength: body.length,
          contentType: metadata.contentType,
          key: normalizedKey,
        };
      } catch (error) {
        if (isMissingFileError(error)) {
          throw new StorageObjectNotFoundError(normalizedKey);
        }

        throw error;
      }
    },
    async getObjectStream(key) {
      const { normalizedKey, objectPath } = resolveObjectPath(key);
      const stats = await statObject(objectPath);

      if (!stats) {
        throw new StorageObjectNotFoundError(normalizedKey);
      }

      const metadata = await readMetadata(objectPath);

      return {
        bucketName: LOCAL_BUCKET_NAME,
        contentLength: stats.size,
        contentType: metadata.contentType,
        key: normalizedKey,
        stream: Readable.toWeb(
          createReadStream(objectPath, { signal }),
        ) as ReadableStream<Uint8Array>,
      };
    },
    async headObject(key) {
      const { normalizedKey, objectPath } = resolveObjectPath(key);
      const stats = await statObject(objectPath);

      if (!stats) {
        return {
          bucketName: LOCAL_BUCKET_NAME,
          exists: false,
          key: normalizedKey,
        };
      }

      const metadata = await readMetadata(objectPath);

      return {
        bucketName: LOCAL_BUCKET_NAME,
        contentLength: stats.size,
        contentType: metadata.contentType,
        exists: true,
        key: normalizedKey,
      };
    },
    async putObject(input) {
      const writeSignal =
        input.signal && signal
          ? AbortSignal.any([signal, input.signal])
          : (input.signal ?? signal);
      const { normalizedKey, objectPath } = resolveObjectPath(input.key);

      const write = input.keepExisting
        ? writeFileIfAbsent
        : writeFileAtomically;

      await mkdir(path.dirname(objectPath), { recursive: true });
      // Metadata first: once the object itself is visible, its content type
      // is already there to be read.
      await write(
        `${objectPath}${METADATA_SUFFIX}`,
        JSON.stringify({
          contentType: input.contentType,
        } satisfies LocalObjectMetadata),
        writeSignal,
      );
      await write(objectPath, input.body, writeSignal);

      return {
        bucketName: LOCAL_BUCKET_NAME,
        key: normalizedKey,
      };
    },
  };
}
