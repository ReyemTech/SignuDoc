import {
  type DbExecutor,
  type DbPool,
  withTransaction,
} from "./db/connection.ts";
import { queueFileDeletions } from "./retention.ts";
import type { StorageService } from "./services/storage.ts";

const unixNow = () => Math.floor(Date.now() / 1000);

export async function registerDraftSources(
  database: DbExecutor,
  id: string,
  keys: string[],
) {
  await database.query(
    "INSERT INTO draft_storage_cleanup (id,kind,storage_keys,due_at) VALUES ($1,'draft_sources',$2,$3)",
    [id, keys, unixNow() + 3600],
  );
}

export async function lockDraftSources(tx: DbExecutor, id: string) {
  const locked = await tx.query(
    "SELECT id FROM draft_storage_cleanup WHERE id=$1 AND kind='draft_sources' FOR UPDATE",
    [id],
  );
  if (locked.rowCount !== 1)
    throw new Error("The draft upload expired before it started.");
}

export async function clearDraftStorageIntent(tx: DbExecutor, id: string) {
  await tx.query("DELETE FROM draft_storage_cleanup WHERE id=$1", [id]);
}

// Called under the intent's row lock, so an ambiguous commit cannot delete
// an owned source. A committed envelope has already removed its intent.
export async function abandonDraftSources(
  pool: DbPool,
  id: string,
): Promise<string[]> {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query<{ storage_keys: string[] }>(
      "DELETE FROM draft_storage_cleanup WHERE id=$1 AND kind='draft_sources' RETURNING storage_keys",
      [id],
    );
    const keys = rows[0]?.storage_keys ?? [];
    await queueFileDeletions(id, keys, unixNow(), tx);
    return keys;
  }, pool);
}

export async function queueClaimRelease(
  database: DbExecutor,
  generation: string,
  marker: string,
) {
  await database.query(
    "INSERT INTO draft_storage_cleanup (id,kind,storage_keys,due_at) VALUES ($1,'upload_release',ARRAY[$2::text],$3) ON CONFLICT (id) DO NOTHING",
    [generation, marker, unixNow()],
  );
}

export async function recoverDraftStorage(
  pool: DbPool,
  storage: StorageService,
) {
  const now = unixNow();
  const due = await pool.query<{ id: string }>(
    "SELECT id FROM draft_storage_cleanup WHERE due_at <= $1 ORDER BY due_at,id LIMIT 500",
    [now],
  );
  for (const { id } of due.rows) {
    await withTransaction(async (tx) => {
      const { rows } = await tx.query<{ kind: string; storage_keys: string[] }>(
        "SELECT kind,storage_keys FROM draft_storage_cleanup WHERE id=$1 AND due_at <= $2 FOR UPDATE SKIP LOCKED",
        [id, now],
      );
      const intent = rows[0];
      if (!intent) return;
      if (intent.kind === "draft_sources") {
        await queueFileDeletions(id, intent.storage_keys, now, tx);
      } else {
        try {
          if (!storage.releaseClaim)
            throw new Error(
              "Upload reservation recovery requires a generation-aware storage service.",
            );
          await storage.releaseClaim(intent.storage_keys[0], id);
        } catch (error) {
          await tx.query(
            "UPDATE draft_storage_cleanup SET due_at=$2 WHERE id=$1",
            [id, now + 60],
          );
          console.error("Could not release the pending PDF reservation", error);
          return;
        }
      }
      await clearDraftStorageIntent(tx, id);
    }, pool);
  }
}
