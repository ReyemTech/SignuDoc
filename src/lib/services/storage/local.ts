import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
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

  function validateGeneration(generation: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(generation))
      throw new Error("Invalid upload reservation generation.");
  }
  async function releaseLocalClaim(objectPath: string, generation: string) {
    validateGeneration(generation);
    try {
      await rm(path.join(objectPath, generation));
    } catch (error) {
      if (
        ["ENOENT", "ENOTDIR"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        return;
      throw error;
    }
    // A newer owner publishes a nonempty directory. rmdir cannot remove it.
    await rmdir(objectPath).catch((error) => {
      if (!["ENOENT", "EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
    });
  }
  return {
    async claimObject(key, generation = "1") {
      validateGeneration(generation);
      const { objectPath } = resolveObjectPath(key);
      await mkdir(path.dirname(objectPath), { recursive: true });
      const staging = objectPath + "." + randomUUID() + ".tmp";
      await mkdir(staging);
      try {
        await writeFile(path.join(staging, generation), "", { signal });
        await rename(staging, objectPath);
        return true;
      } catch (error) {
        if (
          ["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          return false;
        throw error;
      } finally {
        await rm(staging, { force: true, recursive: true });
      }
    },
    async releaseClaim(key, generation) {
      await releaseLocalClaim(resolveObjectPath(key).objectPath, generation);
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
          const file = path.join(folder, entry.name);
          if (entry.isDirectory()) {
            const name = entry.name.replace(
              /\.consumed(?:\.[a-f0-9-]{36}\.tmp)?$/,
              "",
            );
            if (
              name === entry.name ||
              !isPendingUploadKey(
                "uploads/" + owner.name + "/" + name,
                owner.name,
              )
            )
              continue;
            if (entry.name.endsWith(".tmp")) {
              if ((await stat(file)).mtimeMs < cutoff)
                await rm(file, { recursive: true, force: true });
            } else {
              const generations = await readdir(file).catch((error) => {
                if (isMissingFileError(error)) return [];
                throw error;
              });
              for (const generation of generations) {
                const info = await statObject(path.join(file, generation));
                if (info && info.mtimeMs < cutoff)
                  await releaseLocalClaim(file, generation);
              }
            }
            continue;
          }
          if (!entry.isFile()) continue;
          const key = `uploads/${owner.name}/${entry.name.replace(/(?:\.(?:consumed|meta\.json))?(?:\.[a-f0-9-]{36}\.tmp)?$/, "")}`;
          if (!isPendingUploadKey(key, owner.name)) continue;
          const info = await statObject(file);
          if (info && info.mtimeMs < cutoff) await rm(file, { force: true });
        }
      }
    },
    async deleteObject(key) {
      const { normalizedKey, objectPath } = resolveObjectPath(key);
      if (
        parseFinalizationAttemptKey(normalizedKey) ||
        /^users\/[^/]+\/envelopes\/[^/]+\/(?:documents\/[^/]+\/)?original\.pdf$/.test(
          normalizedKey,
        )
      )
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
