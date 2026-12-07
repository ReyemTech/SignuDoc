import assert from "node:assert/strict";
import {
  access,
  mkdtemp,
  rm,
  utimes,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLocalStorageService } from "./local.ts";

test("local upload claims are exclusive and abandoned PDFs expire", async (t) => {
  const rootDir = await mkdtemp(path.join(tmpdir(), "draft-upload-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const storage = createLocalStorageService({ rootDir });
  const key = "uploads/u/00000000-0000-4000-8000-000000000001.pdf";
  const fresh = "uploads/u/00000000-0000-4000-8000-000000000002.pdf";
  for (const object of [key, fresh])
    await storage.putObject({
      body: Uint8Array.of(1),
      key: object,
      contentType: "application/pdf",
    });
  assert.ok(storage.claimObject);
  const claims = await Promise.all([
    storage.claimObject(key + ".consumed"),
    storage.claimObject(key + ".consumed"),
  ]);
  assert.deepEqual(claims.sort(), [false, true]);
  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const object of [key, key + ".consumed/1", key + ".meta.json"])
    await utimes(path.join(rootDir, object), yesterday, yesterday);
  await storage.pruneExpiredUploads!();
  assert.equal((await storage.headObject(key)).exists, false);
  assert.equal(await storage.claimObject(key + ".consumed"), true);
  assert.equal((await storage.headObject(fresh)).exists, true);
});

test("cleanup of a retired source also removes partial writes left by a killed process", async (t) => {
  const rootDir = await mkdtemp(path.join(tmpdir(), "retired-source-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const key = "users/u/envelopes/e/documents/d/original.pdf";
  const directory = path.join(rootDir, path.dirname(key));
  await mkdir(directory, { recursive: true });
  const partial = path.join(
    rootDir,
    key + ".00000000-0000-4000-8000-000000000001.tmp",
  );
  await writeFile(partial, "private bytes");
  await createLocalStorageService({ rootDir }).deleteObject(key);
  await assert.rejects(access(partial), { code: "ENOENT" });
});
