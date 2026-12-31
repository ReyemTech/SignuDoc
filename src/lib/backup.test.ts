import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  isBackupStoreTheAppStore,
  readBackupSettings,
  revokeRestoredCredentials,
} from "./backup.ts";

test("backups are off until a backup store token is set", () => {
  assert.equal(readBackupSettings({}), null);
  assert.deepEqual(
    readBackupSettings({ BACKUP_BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_B_x" }),
    { keepDays: 30, token: "vercel_blob_rw_B_x" },
  );

  for (const [value, expected] of [
    ["7", 7],
    ["0", 30],
    ["many", 30],
    ["99999", 30],
  ] as const) {
    assert.equal(
      readBackupSettings({
        BACKUP_BLOB_READ_WRITE_TOKEN: "t",
        BACKUP_KEEP_DAYS: value,
      })?.keepDays,
      expected,
    );
  }
});

test("a backup token for the app's own store is caught", () => {
  const settings = { keepDays: 30, token: "vercel_blob_rw_AbC123_secret" };

  assert.equal(
    isBackupStoreTheAppStore(settings, {
      BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_abc123_other",
    }),
    true,
  );
  assert.equal(
    isBackupStoreTheAppStore(settings, { BLOB_STORE_ID: "store_AbC123" }),
    true,
  );
  assert.equal(
    isBackupStoreTheAppStore(settings, {
      BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_Other9_x",
    }),
    false,
  );
});

function normalizeSql(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim();
}

test("the SQL in the restore guide matches what a restore runs", async () => {
  const guide = readFileSync(
    new URL("../../docs/backup-and-restore.md", import.meta.url),
    "utf8",
  );
  const heading = guide.indexOf("## Restore a database dump of your own");
  const block = /```sql\n([\s\S]*?)```/.exec(guide.slice(heading))?.[1];

  assert.ok(block, "the guide has a SQL block in that section");

  const documented = normalizeSql(block)
    .split(";")
    .map((statement) => statement.trim())
    .filter(
      (statement) =>
        statement && statement !== "BEGIN" && statement !== "COMMIT",
    );
  const run: string[] = [];

  await revokeRestoredCredentials({
    query: (text: string) => {
      run.push(normalizeSql(text));
      return Promise.resolve({ rowCount: 0 });
    },
  } as never);

  assert.deepEqual(documented, run);
});
