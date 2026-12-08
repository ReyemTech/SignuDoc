import {
  getDb,
  type DbExecutor,
  type DbPool,
  withTransaction,
} from "./db/connection.ts";
import { queueFileDeletions } from "./retention.ts";
import type { StorageService } from "./services/storage.ts";

export type UploadReservation = { marker: string; generation: string };

const unixNow = () => Math.floor(Date.now() / 1000);

// Register every prospective source and marker in one committed statement.
// A process can die inside claimObject before that call returns.
export async function registerDraftSources(
  database: DbExecutor,
  id: string,
  keys: string[],
  reservations: UploadReservation[] = [],
) {
  await database.query(
    `INSERT INTO draft_storage_cleanup (id,kind,storage_keys,due_at)
     SELECT $1,'draft_sources',$2::text[],$3::bigint
     UNION ALL
     SELECT generation,'upload_release',ARRAY[marker],$3::bigint
     FROM unnest($4::text[], $5::text[]) AS claims(generation,marker)`,
    [
      id,
      keys,
      unixNow() + 3600,
      reservations.map((r) => r.generation),
      reservations.map((r) => r.marker),
    ],
  );
}

export async function lockDraftSources(
  tx: DbExecutor,
  id: string,
  reservations: UploadReservation[] = [],
) {
  const ids = [id, ...reservations.map((r) => r.generation)];
  const locked = await tx.query(
    "SELECT id FROM draft_storage_cleanup WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
    [ids],
  );
  if (locked.rowCount !== ids.length)
    throw new Error("The draft upload expired before it started.");
}

export async function clearDraftStorageIntent(
  tx: DbExecutor,
  id: string,
  reservations: UploadReservation[] = [],
) {
  await tx.query("DELETE FROM draft_storage_cleanup WHERE id=ANY($1::text[])", [
    [id, ...reservations.map((r) => r.generation)],
  ]);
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

async function releaseLockedReservation(
  tx: DbExecutor,
  storage: StorageService,
  generation: string,
  marker: string,
) {
  try {
    if (!storage.releaseClaim)
      throw new Error(
        "Upload reservation recovery requires generation-aware storage.",
      );
    await storage.releaseClaim(marker, generation);
  } catch (error) {
    await tx.query("UPDATE draft_storage_cleanup SET due_at=$2 WHERE id=$1", [
      generation,
      unixNow() + 60,
    ]);
    console.error("Could not release the pending PDF reservation", error);
    return;
  }
  await clearDraftStorageIntent(tx, generation);
}

// An absent release intent means the draft transaction consumed the claim.
// This also fences an uncertain COMMIT acknowledgement on the request path.
export async function releaseUnownedUpload(
  reservation: UploadReservation,
  storage: StorageService,
  pool: DbPool = getDb(),
) {
  await withTransaction(async (tx) => {
    const found = await tx.query(
      "SELECT id FROM draft_storage_cleanup WHERE kind='upload_release' AND id=$1 AND storage_keys[1]=$2 FOR UPDATE",
      [reservation.generation, reservation.marker],
    );
    if (found.rowCount)
      await releaseLockedReservation(
        tx,
        storage,
        reservation.generation,
        reservation.marker,
      );
  }, pool);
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
        await releaseLockedReservation(tx, storage, id, intent.storage_keys[0]);
        return;
      }
      await clearDraftStorageIntent(tx, id);
    }, pool);
  }
}
