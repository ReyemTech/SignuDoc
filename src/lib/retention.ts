import { emailSubject } from "./services/email-subject.ts";
import {
  RETENTION_WARNING_DAYS,
  RETENTION_MIN_NOTICE_DAYS,
  readRetentionPolicy,
  retentionNoticeKeySql,
  type RetentionPolicy,
} from "./recovery/retention-policy.ts";
import { isDurableJobsEnabled } from "./recovery/config.ts";
import { enqueueEmail } from "./recovery/email.ts";
import { tryDeliverWorkflowEmails } from "./recovery/workflow-email.ts";
import { describeFilesToKeep, keepPronoun } from "./files-to-keep.ts";
import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryMany,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import { findRecordKeeper } from "./people.ts";
import {
  buildEnvelopeThumbnailKey,
  getRecipientCertificateKey,
  parseFinalizationAttemptKey,
  parseFixedFinalizationKey,
} from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import { createEmailService, type EmailService } from "./services/email.ts";
import { recordSystemAuditEvent } from "./services/system-audit.ts";
import { readStoredSettings } from "./settings.ts";
import { type EnvSource, isHostedMode, resolveAppUrl } from "./utils/env.ts";

export { RETENTION_WARNING_DAYS } from "./recovery/retention-policy.ts";

const DAY_IN_SECONDS = 24 * 60 * 60;
export const STALE_DRAFT_RETENTION_DAYS = 30;
export const ACCOUNT_CLOSURE_EXPORT_WINDOW_DAYS = 30;

type AccountClosureRequestRow = {
  exportExpiresAt: number;
  purgeAfterAt: number;
  requestedAt: number;
  updatedAt: number;
  userId: string;
};

type EnvelopeArtifactRow = {
  evidenceKey: string | null;
  id: string;
  signedPdfKey: string | null;
  sourcePdfKey: string;
  status: "completed" | "declined" | "draft" | "sent" | "voided";
  updatedAt: number;
  userId: string;
};

type ArtifactKeyRow = {
  kind: "source" | "evidence" | "object";
  userId: string | null;
  envelopeId: string;
  storageKey: string;
};

export type ScheduledAccountClosure = {
  alreadyQueued: boolean;
  exportExpiresAt: number;
  purgeAfterAt: number;
  requestedAt: number;
  userId: string;
};

export type RetentionSweepSummary = {
  accountPurgeFailures: string[];
  accountsPurged: number;
  draftDeletionFailures: string[];
  draftsDeleted: number;
  expiredRecipientDownloadTokensDeleted: number;
  finishedEnvelopeDeletionFailures: string[];
  finishedEnvelopesDeleted: number;
  finishedEnvelopeWarningsSent: number;
  /** Queued files of deleted records that could not be removed on retry. */
  pendingFileDeletionFailures: string[];
  /** Files of deleted records that an earlier deletion could not remove. */
  pendingFileDeletionsDone: number;
  /** Trips to a signing provider ended because nobody came back. */
  providerSigningSessionsEnded: number;
  ranAt: number;
};

function getCurrentUnixTimestamp() {
  return Math.floor(Date.now() / 1000);
}

async function getAccountClosureRequestRow(
  userId: string,
  database: DbExecutor,
): Promise<AccountClosureRequestRow | null> {
  return queryOne<AccountClosureRequestRow>(
    database,
    `
      SELECT
        user_id AS "userId",
        requested_at AS "requestedAt",
        export_expires_at AS "exportExpiresAt",
        purge_after_at AS "purgeAfterAt",
        updated_at AS "updatedAt"
      FROM account_closure_requests
      WHERE user_id = $1
    `,
    [userId],
  );
}

async function listDueAccountClosureRequests(
  now: number,
  database: DbExecutor,
): Promise<AccountClosureRequestRow[]> {
  return queryMany<AccountClosureRequestRow>(
    database,
    `
      SELECT
        user_id AS "userId",
        requested_at AS "requestedAt",
        export_expires_at AS "exportExpiresAt",
        purge_after_at AS "purgeAfterAt",
        updated_at AS "updatedAt"
      FROM account_closure_requests
      WHERE purge_after_at <= $1
      ORDER BY purge_after_at ASC, requested_at ASC
    `,
    [now],
  );
}

async function listStaleDraftEnvelopes(
  staleBefore: number,
  database: DbExecutor,
): Promise<EnvelopeArtifactRow[]> {
  return queryMany<EnvelopeArtifactRow>(
    database,
    `
      SELECT
        id,
        user_id AS "userId",
        status,
        source_pdf_key AS "sourcePdfKey",
        signed_pdf_key AS "signedPdfKey",
        evidence_key AS "evidenceKey",
        updated_at AS "updatedAt"
      FROM envelopes
      WHERE status = 'draft'
        AND updated_at < $1
      ORDER BY updated_at ASC, id ASC
    `,
    [staleBefore],
  );
}

async function listEnvelopeArtifactsForUser(
  userId: string,
  database: DbExecutor,
): Promise<EnvelopeArtifactRow[]> {
  return queryMany<EnvelopeArtifactRow>(
    database,
    `
      SELECT
        id,
        user_id AS "userId",
        status,
        source_pdf_key AS "sourcePdfKey",
        signed_pdf_key AS "signedPdfKey",
        evidence_key AS "evidenceKey",
        updated_at AS "updatedAt"
      FROM envelopes
      WHERE user_id = $1
      ORDER BY created_at ASC, id ASC
    `,
    [userId],
  );
}

async function listRelatedStorageKeys(
  envelopeIds: readonly string[],
  database: DbExecutor,
): Promise<Map<string, string[]>> {
  if (envelopeIds.length === 0) {
    return new Map();
  }

  const placeholders = envelopeIds
    .map((_, index) => `$${String(index + 1)}`)
    .join(", ");
  const rows = await queryMany<ArtifactKeyRow>(
    database,
    `
      SELECT envelope_id AS "envelopeId", image_key AS "storageKey", 'object' AS kind, NULL::text AS "userId"
      FROM fields WHERE envelope_id IN (${placeholders}) AND image_key IS NOT NULL
      UNION ALL
      SELECT id, revision_key, 'object', NULL FROM envelopes
      WHERE id IN (${placeholders}) AND revision_key IS NOT NULL
      UNION ALL
      SELECT envelope_id, revision_key, 'object', NULL FROM provider_signing_sessions
      WHERE envelope_id IN (${placeholders}) AND revision_key <> ''
      UNION ALL
      SELECT d.envelope_id, artifact.key, artifact.kind, e.user_id
      FROM envelope_documents d JOIN envelopes e ON e.id=d.envelope_id
      CROSS JOIN LATERAL (VALUES (d.source_pdf_key, 'source'), (d.signed_pdf_key, 'object'),
        (d.provider_revision_key, 'object'), (d.evidence_key, 'evidence')) AS artifact(key, kind)
      WHERE d.envelope_id IN (${placeholders}) AND artifact.key IS NOT NULL
      UNION ALL
      SELECT j.envelope_id, unnest(a.storage_keys), 'object', NULL
      FROM finalization_attempts a JOIN recovery_jobs j ON j.id=a.job_id
      WHERE j.envelope_id IN (${placeholders})
      UNION ALL
      SELECT j.envelope_id, unnest(c.storage_keys), 'object', NULL
      FROM finalization_document_checkpoints c JOIN recovery_jobs j ON j.id=c.job_id
      WHERE j.envelope_id IN (${placeholders})
    `,
    envelopeIds,
  );

  const keysByEnvelopeId = new Map<string, string[]>();
  for (const row of rows) {
    const keys = keysByEnvelopeId.get(row.envelopeId) ?? [];
    keys.push(row.storageKey);
    if (row.kind === "source" && row.userId)
      keys.push(
        buildEnvelopeThumbnailKey({
          envelopeId: row.envelopeId,
          sourcePdfKey: row.storageKey,
          userId: row.userId,
        }),
      );
    if (row.kind === "evidence")
      keys.push(getRecipientCertificateKey(row.storageKey));
    keysByEnvelopeId.set(row.envelopeId, keys);
  }

  return keysByEnvelopeId;
}

function thumbnailKeyOf(
  envelope: Pick<EnvelopeArtifactRow, "id" | "sourcePdfKey" | "userId">,
): string {
  return buildEnvelopeThumbnailKey({
    envelopeId: envelope.id,
    sourcePdfKey: envelope.sourcePdfKey,
    userId: envelope.userId,
  });
}

function buildEnvelopeStorageKeys(
  envelope: Pick<
    EnvelopeArtifactRow,
    "evidenceKey" | "id" | "signedPdfKey" | "sourcePdfKey" | "status" | "userId"
  >,
  relatedKeys: readonly string[],
): string[] {
  const keys = new Set<string>(relatedKeys);

  keys.add(envelope.sourcePdfKey);
  // A picture of the first page is as private as the document itself.
  keys.add(thumbnailKeyOf(envelope));

  if (envelope.signedPdfKey) {
    keys.add(envelope.signedPdfKey);
  }

  if (envelope.evidenceKey) {
    keys.add(envelope.evidenceKey);
    keys.add(getRecipientCertificateKey(envelope.evidenceKey));
  }

  return [...keys];
}

// An expired download link is kept for a year so the signer can still use
// it to ask for a new one (see renewRecipientDownloadLinks).
const EXPIRED_DOWNLOAD_TOKEN_GRACE_SECONDS = 365 * DAY_IN_SECONDS;

async function deleteExpiredRecipientDownloadTokens(
  now: number,
  database: DbExecutor,
): Promise<number> {
  const result = await database.query(
    `
      DELETE FROM recipient_download_tokens
      WHERE expires_at <= $1
    `,
    [now - EXPIRED_DOWNLOAD_TOKEN_GRACE_SECONDS],
  );

  return result.rowCount ?? 0;
}

/** How long past its expiry a claimed signing session is given up on. */
const CLAIMED_PROVIDER_SESSION_GRACE_SECONDS = 60 * 60;

/** How many unused revisions one cleanup deletes, at most. */
const UNUSED_PROVIDER_REVISIONS_PER_SWEEP = 500;

/**
 * Ends the trips to a signing provider that will not finish: sessions the
 * signer never came back to, past their expiry, and sessions a return
 * claimed but never finished (it stopped with its function), an hour past
 * their expiry. Their secrets (the signing link, the submission and the
 * provider's state) go at once, and their prepared revisions with the
 * other unused ones below.
 */
async function endAbandonedProviderSessions(
  now: number,
  database: DbExecutor,
  storageService: StorageService,
): Promise<number> {
  const ended = await database.query(
    `
      UPDATE provider_signing_sessions
      SET state = 'failed', secret_data = ''
      WHERE (state = 'pending' AND expires_at <= $1)
        OR (state = 'signing' AND expires_at <= $2)
    `,
    [now, now - CLAIMED_PROVIDER_SESSION_GRACE_SECONDS],
  );

  await deleteUnusedProviderRevisions(database, storageService);

  return ended.rowCount ?? 0;
}

/**
 * Deletes the signer revisions nothing needs any more: those of sessions
 * that failed, and those a later signer's revision replaced (it contains
 * them). Each is deleted when that happens, and again here in case that
 * delete failed. The session keeps its key until the file is gone or another
 * record owns it. The envelope's
 * current revision is never one of them: only a completed session sets it,
 * in the same transaction that completes the session.
 */
async function deleteUnusedProviderRevisions(
  database: DbExecutor,
  storageService: StorageService,
) {
  const unused = await queryMany<{
    id: string;
    revisionKey: string;
  }>(
    database,
    `
      SELECT sessions.id, sessions.revision_key AS "revisionKey"
      FROM provider_signing_sessions sessions
      JOIN envelopes ON envelopes.id = sessions.envelope_id
      WHERE sessions.revision_key <> ''
        AND (
          sessions.state = 'failed'
          OR (
            sessions.state = 'completed'
            AND envelopes.revision_key IS DISTINCT FROM sessions.revision_key
            AND NOT EXISTS (SELECT 1 FROM envelope_documents d WHERE d.envelope_id=sessions.envelope_id AND d.provider_revision_key=sessions.revision_key)
          )
        )
      ORDER BY sessions.created_at
      LIMIT $1
    `,
    [UNUSED_PROVIDER_REVISIONS_PER_SWEEP],
  );

  for (const session of unused) {
    const retire = async (tx: DbExecutor) => {
      const row = await tx.query(
        "SELECT 1 FROM provider_signing_sessions WHERE id=$1 AND revision_key=$2 FOR UPDATE",
        [session.id, session.revisionKey],
      );
      if (!row.rowCount) return;
      const keys = await unreferencedRetiredKeys(
        tx,
        [session.revisionKey],
        session.id,
      );
      if (keys.length) await storageService.deleteObject(session.revisionKey);
      await tx.query(
        "UPDATE provider_signing_sessions SET revision_key='' WHERE id=$1 AND revision_key=$2",
        [session.id, session.revisionKey],
      );
    };
    try {
      if (isPool(database)) await withTransaction(retire, database);
      else await retire(database);
    } catch (error) {
      console.error(
        `Failed to delete the unused signer revision of session ${session.id}:`,
        error,
      );
    }
  }
}

function getClosureSchedule(requestedAt = getCurrentUnixTimestamp()) {
  const exportExpiresAt =
    requestedAt + ACCOUNT_CLOSURE_EXPORT_WINDOW_DAYS * DAY_IN_SECONDS;

  return {
    exportExpiresAt,
    purgeAfterAt: exportExpiresAt,
    requestedAt,
    updatedAt: requestedAt,
  };
}

export async function scheduleAccountClosure(
  userId: string,
  database: DbExecutor = getDb(),
): Promise<ScheduledAccountClosure> {
  const existingRequest = await getAccountClosureRequestRow(userId, database);

  if (existingRequest) {
    return {
      alreadyQueued: true,
      exportExpiresAt: existingRequest.exportExpiresAt,
      purgeAfterAt: existingRequest.purgeAfterAt,
      requestedAt: existingRequest.requestedAt,
      userId,
    };
  }

  const schedule = getClosureSchedule();

  await database.query(
    `
      INSERT INTO account_closure_requests (
        user_id,
        requested_at,
        export_expires_at,
        purge_after_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5)
    `,
    [
      userId,
      schedule.requestedAt,
      schedule.exportExpiresAt,
      schedule.purgeAfterAt,
      schedule.updatedAt,
    ],
  );

  return {
    alreadyQueued: false,
    exportExpiresAt: schedule.exportExpiresAt,
    purgeAfterAt: schedule.purgeAfterAt,
    requestedAt: schedule.requestedAt,
    userId,
  };
}

const FINISHED_ENVELOPE_STATUSES = ["completed", "declined", "voided"];
/** How many keepers in a row may lose the role before the next run takes over. */
const MAX_KEEPER_ATTEMPTS = 5;

/**
 * On a self-hosted install the organization owns its signed records, so a
 * person leaving must not take them along. Finished envelopes move to an
 * administrator before the
 * account is deleted. Only an administrator may receive them: anyone else
 * would gain documents they were never party to. Each envelope is marked
 * as handed over, so that it moves on again if its keeper stops being an
 * administrator. Returns false when there is no administrator to keep
 * them, which leaves the account for the next run.
 */
async function handOverFinishedEnvelopes(
  userId: string,
  now: number,
  database: DbExecutor,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_KEEPER_ATTEMPTS; attempt += 1) {
    const finished = await queryOne<{ count: string }>(
      database,
      `
        SELECT count(*)::text AS count
        FROM envelopes
        WHERE user_id = $1
          AND (status = ANY($2::text[]) OR (part11 AND status <> 'draft'))
      `,
      [userId, FINISHED_ENVELOPE_STATUSES],
    );

    if (Number(finished?.count ?? 0) === 0) {
      return true;
    }

    const keeperId = await findRecordKeeper(userId, database);

    if (!keeperId) {
      return false;
    }

    // The keeper was an administrator when chosen, but that role can be
    // taken away at any moment. So the move looks at the keeper again while
    // it holds their row: a removal already under way finishes first and is
    // seen here, and one that starts now waits until the records have
    // moved. Nothing moves to someone who is no longer an administrator.
    // An envelope that was handed over before keeps the day it first was.
    const moved = await database.query(
      `
        UPDATE envelopes e
        SET user_id = k.id,
            handed_over_at = COALESCE(e.handed_over_at, $4)
        FROM (
          SELECT u.id
          FROM "user" u
          WHERE u.id = $1
            AND u.role = 'admin'
            AND NOT EXISTS (
              SELECT 1 FROM account_closure_requests c WHERE c.user_id = u.id
            )
          FOR SHARE OF u
        ) k
        WHERE e.user_id = $2
          -- A Part 11 envelope still out for signature is a record too.
          AND (e.status = ANY($3::text[]) OR (e.part11 AND e.status <> 'draft'))
      `,
      [keeperId, userId, FINISHED_ENVELOPE_STATUSES, now],
    );

    if ((moved.rowCount ?? 0) > 0) {
      console.info(
        `Moved finished envelopes from closed account ${userId} to ${keeperId}.`,
      );

      return true;
    }

    // The keeper stopped being one in between. Look for another.
  }

  return false;
}

export class AccountPurgeDeferredError extends Error {
  constructor(userId: string, reason?: string) {
    super(
      reason ??
        `Account ${userId} holds finished envelopes and no other user can keep them. Its purge is deferred until another administrator exists or the records are exported and deleted by hand.`,
    );
    this.name = "AccountPurgeDeferredError";
  }
}

function isPool(database: DbExecutor): database is ReturnType<typeof getDb> {
  return "connect" in database && "totalCount" in database;
}

/**
 * Deletes the account with everything that hangs on it, queues the files
 * those rows pointed at in `pending_file_deletions` in the same
 * transaction, and returns those keys. Returns null when the account is
 * already gone. With `keepFinishedEnvelopes`, finished envelopes are handed
 * to an administrator first, and the account stays
 * (AccountPurgeDeferredError) when there is none to take them.
 *
 * The account's row is locked before the files are listed. Saving a
 * template or uploading a document writes a row that points at the account,
 * and Postgres makes such a write wait for this lock. So a save that got in
 * first has finished and its file is in the list, and one that comes after
 * finds no account, fails, and takes its own file back. Without the lock a
 * save could land between the list and the delete: its row went with the
 * account and its file stayed, with nothing left that knew of it.
 */
async function deleteAccountRows(
  userId: string,
  now: number,
  keepFinishedEnvelopes: boolean,
  database: DbExecutor,
  env: EnvSource,
): Promise<string[] | null> {
  const account = await queryOne<{ id: string }>(
    database,
    `SELECT id FROM "user" WHERE id = $1 FOR UPDATE`,
    [userId],
  );

  if (!account) {
    return null;
  }

  // Serialize erasure with signature acceptance and publication in both
  // modes. If publication wins, a fresh enumeration sees its three names.
  // If purge wins, publication waits and then finds its parent gone.
  // NO KEY UPDATE remains compatible with audit foreign-key checks.
  await database.query(
    `SELECT id FROM envelopes WHERE user_id = $1 FOR NO KEY UPDATE`,
    [userId],
  );

  if (keepFinishedEnvelopes) {
    // The JSON lookup also works on a disabled install predating the migration.
    if (
      await queryOne(
        database,
        `SELECT id FROM envelopes WHERE user_id=$1 AND status='sent'
      AND to_jsonb(envelopes)->>'finalization_pending'='true' LIMIT 1`,
        [userId],
      )
    )
      throw new AccountPurgeDeferredError(
        userId,
        "Account purge deferred while accepted signatures await final documents.",
      );

    if (!(await handOverFinishedEnvelopes(userId, now, database))) {
      throw new AccountPurgeDeferredError(userId);
    }
  }

  const envelopes = await listEnvelopeArtifactsForUser(userId, database);
  const relatedKeysByEnvelope = await listRelatedStorageKeys(
    envelopes.map((envelope) => envelope.id),
    database,
  );
  const storageKeys = new Map<string, string>();

  for (const envelope of envelopes) {
    const keys = buildEnvelopeStorageKeys(
      envelope,
      relatedKeysByEnvelope.get(envelope.id) ?? [],
    );
    for (const key of keys) {
      if (!storageKeys.has(key)) {
        storageKeys.set(key, envelope.id);
      }
    }
  }

  // Templates go with the account: their rows with the user's row below,
  // their documents here.
  const templates = await queryMany<{ id: string; sourcePdfKey: string }>(
    database,
    `SELECT id, source_pdf_key AS "sourcePdfKey" FROM templates WHERE user_id = $1`,
    [userId],
  );

  for (const template of templates) {
    if (!storageKeys.has(template.sourcePdfKey)) {
      storageKeys.set(template.sourcePdfKey, `template:${template.id}`);
    }
  }

  // The access it ends is worth a line in the install's trail, which lands
  // or rolls back with the delete. The hosted service keeps nothing of a
  // closed account, its address included.
  const closed = await queryOne<{ email: string }>(
    database,
    `SELECT email FROM "user" WHERE id = $1`,
    [userId],
  );

  // The account's API keys go with its row below. revokeApiKey locks a key
  // row and then the audit chain, so the key rows are taken here, before
  // the audit event: in the other order a revoke at the same moment and
  // this delete would each hold what the other waits for.
  await database.query(
    `SELECT id FROM api_keys WHERE user_id = $1 FOR UPDATE`,
    [userId],
  );

  await recordSystemAuditEvent(
    {
      actorEmail: null,
      // The daily job deletes it, not a person. The account's own
      // account_closure_requested event names who asked.
      actorType: "system",
      actorUserId: null,
      event: "account_deleted",
      metadata: {
        email: keepFinishedEnvelopes ? (closed?.email ?? null) : null,
        reason: "closure_requested",
      },
      targetUserId: userId,
    },
    database,
  );

  // The relation may be absent on a legacy install.
  // Account mail and owner notices go with the account. A retained envelope
  // keeps its sealing snapshot, recipient mail and tombstones. The frozen
  // user_id remains part of their authenticated identity. Removed envelopes
  // cascade all their jobs, including when the feature flag is off.
  if (
    isDurableJobsEnabled(env) ||
    (
      await queryOne<{ present: boolean }>(
        database,
        "SELECT to_regclass('public.recovery_jobs') IS NOT NULL AS present",
      )
    )?.present
  ) {
    await database.query(
      `DELETE FROM public.recovery_jobs WHERE user_id = $1 AND COALESCE(purge_with_user,
        -- Backups and encrypted jobs created before explicit lifetime tracking.
        envelope_id IS NULL OR dedupe_key IN (
          'completion/' || envelope_id || '/sender', 'decline/' || envelope_id || '/sender'
        ) OR starts_with(dedupe_key, 'expiry-notice/' || envelope_id || '/')
          OR starts_with(dedupe_key, 'retention-notice/' || envelope_id || '/')
      )`,
      [userId],
    );
  }

  await database.query(
    `
      DELETE FROM "user"
      WHERE id = $1
    `,
    [userId],
  );

  return queueRetiredFiles(storageKeys, now, database);
}

async function purgeQueuedAccount(
  userId: string,
  now: number,
  database: DbExecutor,
  storageService: StorageService,
  env: EnvSource = process.env,
): Promise<{ filesLeft: boolean; purged: boolean }> {
  // On a self-hosted install the finished envelopes stay with the
  // organization. Hosted mode keeps nothing of a closed account.
  const keepFinishedEnvelopes = !isHostedMode(env);

  // One transaction, so the locks on the account and its envelopes hold
  // from the hand-over and the list of its files to the delete, and the
  // queued file deletions commit with the row removal. A caller that hands
  // in its own connection decides where its transaction ends.
  const storageKeys = isPool(database)
    ? await withTransaction(
        (tx) => deleteAccountRows(userId, now, keepFinishedEnvelopes, tx, env),
        database,
      )
    : await deleteAccountRows(
        userId,
        now,
        keepFinishedEnvelopes,
        database,
        env,
      );

  if (!storageKeys) {
    return { filesLeft: false, purged: false };
  }

  // Only once the rows are gone for good. A file that cannot be deleted
  // stays queued in pending_file_deletions for the next sweep, and this run
  // is reported as failed for it.
  let filesLeft = false;

  for (const key of storageKeys) {
    if (!(await deleteRetiredFile(key, database, storageService))) {
      filesLeft = true;
    }
  }

  return { filesLeft, purged: true };
}

/**
 * Deletes a stale draft's row if it has not been touched since it was
 * listed, and queues its files for deletion in the same transaction.
 */
async function deleteStaleDraftRow(
  envelope: EnvelopeArtifactRow,
  now: number,
  tx: DbExecutor,
): Promise<string[] | null> {
  const locked = await tx.query(
    `
      SELECT 1
      FROM envelopes
      WHERE id = $1
        AND user_id = $2
        AND status = 'draft'
        AND updated_at = $3
      FOR UPDATE
    `,
    [envelope.id, envelope.userId, envelope.updatedAt],
  );

  if (locked.rowCount !== 1) {
    return null;
  }

  const keys = await listEnvelopeStorageKeys(envelope.id, tx);
  await tx.query(
    `
      DELETE FROM envelopes
      WHERE id = $1
        AND user_id = $2
        AND status = 'draft'
        AND updated_at = $3
    `,
    [envelope.id, envelope.userId, envelope.updatedAt],
  );

  return queueRetiredEnvelopeFiles(envelope.id, keys, now, tx);
}

async function purgeStaleDraftEnvelope(
  envelope: EnvelopeArtifactRow,
  now: number,
  database: DbExecutor,
  storageService: StorageService,
): Promise<{ deleted: boolean; filesLeft: boolean }> {
  // The row goes first, in one transaction with its files on the queue,
  // then the files. A storage failure or crash after commit leaves the
  // keys queued for the next sweep.
  const removeRow = (tx: DbExecutor) => deleteStaleDraftRow(envelope, now, tx);
  const keys = isPool(database)
    ? await withTransaction(removeRow, database)
    : await removeRow(database);

  if (!keys) {
    return { deleted: false, filesLeft: false };
  }

  let filesLeft = false;

  for (const key of keys) {
    if (!(await deleteRetiredFile(key, database, storageService))) {
      filesLeft = true;
    }
  }

  return { deleted: true, filesLeft };
}

type FinishedEnvelopeRow = EnvelopeArtifactRow & {
  finishedAt: number;
  ownerEmail: string;
  ownerName: string;
  retentionWarnedAt: number | null;
  title: string;
};

/**
 * Deletes a finished envelope's row for the retention period, unless it
 * has moved on or an administrator's scheduled deletion now stands, and
 * queues its files for deletion once this commits. Locks the envelope row
 * as scheduling a deletion does.
 */
async function deleteFinishedEnvelopeRow(
  envelope: FinishedEnvelopeRow,
  now: number,
  scheduledDeletionsExist: boolean,
  tx: DbExecutor,
): Promise<string[] | null> {
  const locked = await tx.query(
    `SELECT 1 FROM envelopes WHERE id = $1 AND status = $2 FOR UPDATE`,
    [envelope.id, envelope.status],
  );

  if (locked.rowCount !== 1) {
    return null;
  }

  if (scheduledDeletionsExist) {
    const scheduled = await tx.query(
      `
        SELECT 1
        FROM scheduled_envelope_deletions
        WHERE envelope_id = $1 AND cancelled_at IS NULL
      `,
      [envelope.id],
    );

    if (scheduled.rowCount === 1) {
      return null;
    }
  }

  const keys = await listEnvelopeStorageKeys(envelope.id, tx);
  await tx.query(`DELETE FROM envelopes WHERE id = $1`, [envelope.id]);

  return queueRetiredEnvelopeFiles(envelope.id, keys, now, tx);
}

async function hasScheduledDeletionsTable(
  database: DbExecutor,
): Promise<boolean> {
  const result = await database.query<{ present: boolean }>(
    `SELECT to_regclass('scheduled_envelope_deletions') IS NOT NULL AS present`,
  );

  return result.rows[0]?.present === true;
}

/**
 * Finished envelopes there is something to do with now: not yet warned and
 * inside the warning window, or warned long enough ago and past the period.
 * Envelopes waiting out their notice are left out, so they cannot fill the
 * batch and hold back the ones behind them.
 */
async function listFinishedEnvelopesToHandle(
  {
    deleteBefore,
    policy,
    scheduledDeletionsExist,
    warnBefore,
    warnedBefore,
  }: {
    deleteBefore: number;
    policy: RetentionPolicy | null;
    scheduledDeletionsExist: boolean;
    warnBefore: number;
    warnedBefore: number;
  },
  database: DbExecutor,
): Promise<FinishedEnvelopeRow[]> {
  const warnedAt = policy
    ? `CASE WHEN e.retention_warning_key = ${retentionNoticeKeySql("$4")} THEN e.retention_warned_at END`
    : "e.retention_warned_at";
  // An administrator's scheduled deletion has its own notice and wait,
  // which this timer must not cut short.
  const scheduledDeletionClause = scheduledDeletionsExist
    ? `AND NOT EXISTS (
          SELECT 1
          FROM scheduled_envelope_deletions s
          WHERE s.envelope_id = e.id AND s.cancelled_at IS NULL
        )`
    : "";
  return queryMany<FinishedEnvelopeRow>(
    database,
    `
      SELECT
        e.id,
        e.user_id AS "userId",
        e.status,
        e.title,
        e.source_pdf_key AS "sourcePdfKey",
        e.signed_pdf_key AS "signedPdfKey",
        e.evidence_key AS "evidenceKey",
        e.updated_at AS "updatedAt",
        (${warnedAt}) AS "retentionWarnedAt",
        COALESCE(e.completed_at, e.declined_at, e.voided_at, e.updated_at) AS "finishedAt",
        u.email AS "ownerEmail",
        u.name AS "ownerName"
      FROM envelopes e
      JOIN "user" u ON u.id = e.user_id
      WHERE e.status IN ('completed', 'declined', 'voided')
        -- Part 11 records are kept for as long as the rules that apply to
        -- them say, never by this timer.
        AND NOT e.part11
        ${scheduledDeletionClause}
        AND (
          (
            (${warnedAt}) IS NULL
            ${
              policy
                ? `AND NOT EXISTS (
              SELECT 1 FROM recovery_jobs r WHERE r.dedupe_key = ${retentionNoticeKeySql("$4")}
            )`
                : ""
            }
            AND COALESCE(e.completed_at, e.declined_at, e.voided_at, e.updated_at) < $1
          )
          OR (
            (${warnedAt}) <= $3
            AND COALESCE(e.completed_at, e.declined_at, e.voided_at, e.updated_at) < $2
          )
        )
      ORDER BY "finishedAt" ASC, e.id ASC
      LIMIT 500
    `,
    [
      warnBefore,
      deleteBefore,
      warnedBefore,
      ...(policy ? [policy.generation] : []),
    ],
  );
}

function formatDay(timestamp: number): string {
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

function buildRetentionWarning(
  envelope: Pick<
    FinishedEnvelopeRow,
    "id" | "ownerEmail" | "ownerName" | "status" | "title"
  >,
  deleteOn: number,
) {
  const appUrl = resolveAppUrl();
  const link = appUrl ? `${appUrl}/envelopes/${envelope.id}` : null;

  return {
    subject: emailSubject`"${envelope.title}" will be deleted on ${formatDay(deleteOn)}`,
    template: "retention_notice" as const,
    textBody: [
      `Hello ${envelope.ownerName},`,
      "",
      `Your organization keeps finished documents for a set time. "${envelope.title}" and its audit trail will be deleted on or after ${formatDay(deleteOn)}.`,
      "",
      `Download ${describeFilesToKeep(envelope.status)} now if you need to keep ${keepPronoun(envelope.status)}.`,
      ...(link ? ["", link] : []),
    ].join("\n"),
    to: envelope.ownerEmail,
  };
}

async function warnBeforeRetentionDeletion(
  envelope: FinishedEnvelopeRow,
  deleteOn: number,
  now: number,
  database: DbExecutor,
  emailService: EmailService,
) {
  await emailService.send(buildRetentionWarning(envelope, deleteOn), {
    idempotencyKey: `retention-notice/${envelope.id}`,
  });

  await database.query(
    `UPDATE envelopes SET retention_warned_at = $1 WHERE id = $2`,
    [now, envelope.id],
  );
}

async function enqueueRetentionWarning(
  envelopeId: string,
  now: number,
  database: DbExecutor,
): Promise<string | undefined> {
  const enqueue = async (tx: DbExecutor) => {
    const policy = await readRetentionPolicy(tx, true);
    if (!policy) return;
    const current = await queryOne<
      Pick<
        FinishedEnvelopeRow,
        | "id"
        | "ownerEmail"
        | "ownerName"
        | "status"
        | "userId"
        | "title"
        | "finishedAt"
        | "retentionWarnedAt"
      > & { warningKey: string | null; noticeKey: string }
    >(
      tx,
      `SELECT e.id, e.title, e.status, e.user_id AS "userId", u.email AS "ownerEmail", u.name AS "ownerName",
        COALESCE(e.completed_at, e.declined_at, e.voided_at, e.updated_at) AS "finishedAt",
        e.retention_warned_at AS "retentionWarnedAt",
        e.retention_warning_key AS "warningKey", ${retentionNoticeKeySql("$2")} AS "noticeKey"
      FROM envelopes e JOIN "user" u ON u.id = e.user_id
      WHERE e.id = $1 AND e.status IN ('completed', 'declined', 'voided') AND NOT e.part11
      FOR NO KEY UPDATE OF e FOR SHARE OF u`,
      [envelopeId, policy.generation],
    );
    if (!current) return;

    if (
      (current.retentionWarnedAt !== null &&
        current.warningKey === current.noticeKey) ||
      current.finishedAt >=
        now - (policy.days - RETENTION_WARNING_DAYS) * DAY_IN_SECONDS
    )
      return;

    const dedupeKey = current.noticeKey;
    const existing = await queryOne<{ id: string }>(
      tx,
      "SELECT id FROM recovery_jobs WHERE dedupe_key = $1",
      [dedupeKey],
    );
    if (existing) return;

    const deleteOn = Math.max(
      current.finishedAt + policy.days * DAY_IN_SECONDS,
      now + RETENTION_MIN_NOTICE_DAYS * DAY_IN_SECONDS,
    );
    const { id } = await enqueueEmail(
      {
        message: buildRetentionWarning(current, deleteOn),
        dedupeKey,
        envelopeId: current.id,
        userId: current.userId,
        acknowledgement: {
          kind: "retention_warning",
          policyGeneration: policy.generation,
          noticeKey: dedupeKey,
        },
      },
      { database: tx },
    );
    return id;
  };
  return isPool(database)
    ? withTransaction(enqueue, database)
    : enqueue(database);
}

async function deleteUnderRetentionPolicy(
  envelopeId: string,
  now: number,
  database: DbExecutor,
  storageService: StorageService,
  scheduledDeletionsExist: boolean,
): Promise<boolean> {
  const remove = async (tx: DbExecutor) => {
    const policy = await readRetentionPolicy(tx, true);
    if (!policy) return null;
    const current = await queryOne<{
      finishedAt: number;
      warnedAt: number;
    }>(
      tx,
      `SELECT retention_warned_at AS "warnedAt",
          COALESCE(e.completed_at, e.declined_at, e.voided_at, e.updated_at) AS "finishedAt"
        FROM envelopes e JOIN "user" u ON u.id=e.user_id
        WHERE e.id = $1 AND status IN ('completed', 'declined', 'voided')
          AND NOT part11 AND retention_warned_at IS NOT NULL
          AND retention_warning_key = ${retentionNoticeKeySql("$2")}
        FOR NO KEY UPDATE OF e FOR SHARE OF u`,
      [envelopeId, policy.generation],
    );
    if (!current) return null;
    if (scheduledDeletionsExist) {
      const scheduled = await tx.query(
        `SELECT 1 FROM scheduled_envelope_deletions WHERE envelope_id = $1 AND cancelled_at IS NULL`,
        [envelopeId],
      );
      if (scheduled.rowCount === 1) return null;
    }
    if (
      current.warnedAt > now - RETENTION_MIN_NOTICE_DAYS * DAY_IN_SECONDS ||
      current.finishedAt >= now - policy.days * DAY_IN_SECONDS
    )
      return null;

    const keys = await listEnvelopeStorageKeys(envelopeId, tx);
    await tx.query("DELETE FROM envelopes WHERE id = $1", [envelopeId]);
    return queueRetiredEnvelopeFiles(envelopeId, keys, now, tx);
  };

  const keys = isPool(database)
    ? await withTransaction(remove, database)
    : await remove(database);
  if (!keys) return false;
  if (isPool(database)) {
    for (const key of keys)
      await deleteRetiredFile(key, database, storageService);
  }
  return true;
}

/**
 * Applies the install's retention period to finished envelopes: a warning to
 * the sender first, deletion once the period has passed and the warning is
 * at least RETENTION_MIN_NOTICE_DAYS old.
 */
async function applyRetentionPeriod(
  retentionDays: number,
  policy: RetentionPolicy | null,
  now: number,
  database: DbExecutor,
  storageService: StorageService,
  emailService: () => EmailService,
  injectedEmailService: EmailService | undefined,
  summary: RetentionSweepSummary,
) {
  const warnBefore =
    now - (retentionDays - RETENTION_WARNING_DAYS) * DAY_IN_SECONDS;
  // A database the scheduled-deletion migration has not reached yet has
  // no such deletions, and its retention keeps working.
  const scheduledDeletionsExist = await hasScheduledDeletionsTable(database);
  const candidates = await listFinishedEnvelopesToHandle(
    {
      deleteBefore: now - retentionDays * DAY_IN_SECONDS,
      policy,
      scheduledDeletionsExist,
      warnBefore,
      warnedBefore: now - RETENTION_MIN_NOTICE_DAYS * DAY_IN_SECONDS,
    },
    database,
  );
  const jobs: string[] = [];
  for (const envelope of candidates) {
    const deleteOn = envelope.finishedAt + retentionDays * DAY_IN_SECONDS;

    try {
      if (envelope.retentionWarnedAt === null) {
        const earliestDeleteOn = Math.max(
          deleteOn,
          now + RETENTION_MIN_NOTICE_DAYS * DAY_IN_SECONDS,
        );
        if (policy) {
          const id = await enqueueRetentionWarning(envelope.id, now, database);
          if (id) jobs.push(id);
        } else {
          await warnBeforeRetentionDeletion(
            envelope,
            earliestDeleteOn,
            now,
            database,
            emailService(),
          );
          summary.finishedEnvelopeWarningsSent += 1;
        }
        continue;
      }

      if (
        deleteOn > now ||
        envelope.retentionWarnedAt >
          now - RETENTION_MIN_NOTICE_DAYS * DAY_IN_SECONDS
      ) {
        continue;
      }

      if (policy) {
        if (
          await deleteUnderRetentionPolicy(
            envelope.id,
            now,
            database,
            storageService,
            scheduledDeletionsExist,
          )
        ) {
          summary.finishedEnvelopesDeleted += 1;
        }
        continue;
      }
      // The row goes first, in one transaction with the files' place on
      // the queue, then the files. An administrator scheduling the
      // envelope's deletion holds the same lock, so one of the two sees
      // the other: a request made since the list was read keeps it.
      const removeRow = (tx: DbExecutor) =>
        deleteFinishedEnvelopeRow(envelope, now, scheduledDeletionsExist, tx);
      const keys = isPool(database)
        ? await withTransaction(removeRow, database)
        : await removeRow(database);

      if (keys) {
        summary.finishedEnvelopesDeleted += 1;

        // A file that cannot be deleted stays queued for the next sweep,
        // and this run is reported as failed for it.
        let filesLeft = false;

        for (const key of keys) {
          if (!(await deleteRetiredFile(key, database, storageService))) {
            filesLeft = true;
          }
        }

        if (filesLeft) {
          summary.finishedEnvelopeDeletionFailures.push(envelope.id);
        }
      }
    } catch (error) {
      summary.finishedEnvelopeDeletionFailures.push(envelope.id);
      console.error(
        `Retention period handling failed for envelope ${envelope.id}:`,
        error,
      );
    }
  }
  if (isPool(database)) {
    const sent = await tryDeliverWorkflowEmails(jobs, {
      database,
      emailService: injectedEmailService,
    });
    summary.finishedEnvelopeWarningsSent += sent.size;
  }
}

async function listEnvelopeArtifacts(
  envelopeIds: readonly string[],
  database: DbExecutor,
): Promise<EnvelopeArtifactRow[]> {
  return queryMany<EnvelopeArtifactRow>(
    database,
    `
      SELECT
        id,
        user_id AS "userId",
        status,
        source_pdf_key AS "sourcePdfKey",
        signed_pdf_key AS "signedPdfKey",
        evidence_key AS "evidenceKey",
        updated_at AS "updatedAt"
      FROM envelopes
      WHERE id = ANY($1::text[])
    `,
    [envelopeIds],
  );
}

/**
 * Every stored file of an envelope: its PDFs, certificates, first-page
 * picture, drawn signatures and signing-provider revisions. Read it before
 * the row goes, as the row is what names them.
 */
export async function listEnvelopeStorageKeys(
  envelopeId: string,
  database: DbExecutor,
): Promise<string[]> {
  const [envelope] = await listEnvelopeArtifacts([envelopeId], database);

  if (!envelope) {
    return [];
  }

  const relatedKeysByEnvelope = await listRelatedStorageKeys(
    [envelope.id],
    database,
  );

  return buildEnvelopeStorageKeys(
    envelope,
    relatedKeysByEnvelope.get(envelope.id) ?? [],
  );
}

/** How many queued file deletions one cleanup tries, at most. */
const PENDING_FILE_DELETIONS_PER_SWEEP = 500;

type DeletionQueue =
  "pending_file_deletions" | "pending_finalization_output_deletions";

function retiredFileQueue(key: string): DeletionQueue {
  return parseFixedFinalizationKey(key)
    ? "pending_finalization_output_deletions"
    : "pending_file_deletions";
}

async function queuePendingFileDeletions(
  entries: readonly { envelopeId: string; storageKey: string }[],
  now: number,
  database: DbExecutor,
  queue: DeletionQueue,
): Promise<void> {
  if (entries.length === 0) {
    return;
  }

  await database.query(
    `
      INSERT INTO ${queue} (storage_key, envelope_id, queued_at)
      SELECT storage_key, envelope_id, $3
      FROM unnest($1::text[], $2::text[]) AS pending(storage_key, envelope_id)
      ON CONFLICT (storage_key) DO NOTHING
    `,
    [
      entries.map((entry) => entry.storageKey),
      entries.map((entry) => entry.envelopeId),
      now,
    ],
  );
}

async function referencedStorageKeys(
  tx: DbExecutor,
  keys: readonly string[],
  retiringSessionId: string | null = null,
): Promise<Set<string>> {
  const shared = await queryMany<{ key: string }>(
    tx,
    `
    SELECT key FROM unnest($1::text[]) AS key
    WHERE EXISTS (SELECT 1 FROM templates WHERE source_pdf_key=key)
      OR EXISTS (SELECT 1 FROM envelopes WHERE key IN (source_pdf_key,signed_pdf_key,revision_key,evidence_key)
        OR evidence_key=regexp_replace(key,'/recipient[.](pdf|json)$','/internal.\\1'))
      OR EXISTS (SELECT 1 FROM envelope_documents WHERE key IN (source_pdf_key,signed_pdf_key,provider_revision_key,evidence_key)
        OR evidence_key=regexp_replace(key,'/recipient[.](pdf|json)$','/internal.\\1'))
      OR EXISTS (SELECT 1 FROM fields WHERE image_key=key)
      OR EXISTS (SELECT 1 FROM provider_signing_sessions WHERE revision_key=key AND id IS DISTINCT FROM $2)
      OR EXISTS (SELECT 1 FROM finalization_attempts WHERE key=ANY(storage_keys))
      OR EXISTS (SELECT 1 FROM finalization_document_checkpoints WHERE key=ANY(storage_keys))
    `,
    [keys, retiringSessionId],
  );
  return new Set(shared.map((row) => row.key));
}

/** Acquire these locks after removing the owning rows. When two purges
 * overlap, the last owner to commit is responsible for their shared files. */
export async function unreferencedRetiredKeys(
  tx: DbExecutor,
  candidates: readonly string[],
  retiringSessionId: string | null = null,
) {
  if (!candidates.length) return [];
  const keys = [...candidates].sort();
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended(key, 37)) FROM unnest($1::text[]) AS key ORDER BY key",
    [keys],
  );
  const held = await referencedStorageKeys(tx, keys, retiringSessionId);
  return keys.filter((key) => !held.has(key));
}

async function queueRetiredFiles(
  files: ReadonlyMap<string, string>,
  now: number,
  tx: DbExecutor,
): Promise<string[]> {
  const retired = await unreferencedRetiredKeys(tx, [...files.keys()]);
  for (const queue of [
    "pending_file_deletions",
    "pending_finalization_output_deletions",
  ] as const) {
    const entries = retired
      .filter((key) => retiredFileQueue(key) === queue)
      .map((storageKey) => ({
        storageKey,
        envelopeId: files.get(storageKey)!,
      }));
    await queuePendingFileDeletions(entries, now, tx, queue);
  }
  return retired;
}

export function deleteRetiredFile(
  key: string,
  db: DbExecutor,
  storage: StorageService,
) {
  return deletePendingFile(key, db, storage, retiredFileQueue(key));
}

export function queueRetiredEnvelopeFiles(
  envelopeId: string,
  keys: readonly string[],
  now: number,
  tx: DbExecutor,
) {
  return queueRetiredFiles(
    new Map(keys.map((key) => [key, envelopeId])),
    now,
    tx,
  );
}

/**
 * Names files to delete once the transaction that deletes their envelope
 * has committed. Until `deletePendingFile` removes one, the daily cleanup
 * keeps trying it.
 */
export async function queueFileDeletions(
  envelopeId: string,
  keys: readonly string[],
  now: number,
  database: DbExecutor,
): Promise<void> {
  if (keys.length === 0) {
    return;
  }

  await database.query(
    `
      INSERT INTO pending_file_deletions (storage_key, envelope_id, queued_at)
      SELECT key, $2, $3 FROM unnest($1::text[]) AS key
      ON CONFLICT (storage_key) DO NOTHING
    `,
    [keys, envelopeId, now],
  );
}

type PublishedOutputKeys = {
  signed_pdf_key: string | null;
  evidence_key: string | null;
};

function lockOutputEnvelope(tx: DbExecutor, envelopeId: string) {
  return queryOne<PublishedOutputKeys>(
    tx,
    "SELECT signed_pdf_key,evidence_key FROM envelopes WHERE id=$1 FOR NO KEY UPDATE",
    [envelopeId],
  );
}

async function isPublishedOutput(
  tx: DbExecutor,
  envelope: PublishedOutputKeys | null,
  key: string,
  fixed: NonNullable<ReturnType<typeof parseFixedFinalizationKey>>,
) {
  if (
    envelope?.signed_pdf_key === key ||
    envelope?.evidence_key === fixed.internalKey
  )
    return true;
  return (await referencedStorageKeys(tx, [key])).has(key);
}

/** An ambiguous COMMIT may already have published some or all of these names. */
export async function discardUnpublishedFinalizationOutputs(
  envelopeId: string,
  keys: readonly string[],
  database: DbPool,
  storageService: StorageService,
) {
  if (!keys.length) return;
  const queued = await withTransaction(async (tx) => {
    const envelope = await lockOutputEnvelope(tx, envelopeId);
    const abandoned: string[] = [];
    for (const key of keys) {
      const fixed = parseFixedFinalizationKey(key);
      if (!fixed || fixed.envelopeId !== envelopeId)
        throw new Error("Unrecognized synchronous finalization output");
      if (!(await isPublishedOutput(tx, envelope, key, fixed)))
        abandoned.push(key);
    }
    if (abandoned.length)
      await tx.query(
        `INSERT INTO pending_finalization_output_deletions (storage_key,envelope_id,queued_at)
          SELECT key,$2,$3 FROM unnest($1::text[]) AS key
          ON CONFLICT (storage_key) DO NOTHING`,
        [abandoned, envelopeId, getCurrentUnixTimestamp()],
      );
    return abandoned;
  }, database);
  for (const key of queued)
    await deletePendingFile(
      key,
      database,
      storageService,
      "pending_finalization_output_deletions",
    );
}

/**
 * Deletes one queued file and takes it off the queue. Returns false, after
 * logging, when it could not, so it stays queued for the next cleanup.
 */
export async function deletePendingFile(
  key: string,
  database: DbExecutor,
  storageService: StorageService,
  queue:
    | "pending_file_deletions"
    | "pending_finalization_output_deletions" = "pending_file_deletions",
): Promise<boolean> {
  try {
    const fixed = parseFixedFinalizationKey(key);
    if (fixed) {
      // A retry may already have read this name from the deletion queue
      // when another signer claims it. Hold the publisher's envelope lock
      // through both the ownership check and any external delete.
      const remove = async (tx: DbExecutor) => {
        const envelope = await lockOutputEnvelope(tx, fixed.envelopeId);
        // A second sweeper may have handled this queued name while we waited.
        if (
          queue === "pending_finalization_output_deletions" &&
          !(await queryOne(
            tx,
            "SELECT 1 FROM pending_finalization_output_deletions WHERE storage_key=$1 FOR UPDATE",
            [key],
          ))
        )
          return;
        if (!(await isPublishedOutput(tx, envelope, key, fixed)))
          await storageService.deleteObject(key);
        await tx.query(`DELETE FROM ${queue} WHERE storage_key = $1`, [key]);
      };
      if (isPool(database)) await withTransaction(remove, database);
      else await remove(database);
      return true;
    }
    if (queue === "pending_finalization_output_deletions")
      throw new Error("Unexpected key in finalization output cleanup queue");
    const attempt = parseFinalizationAttemptKey(key);
    if (attempt) {
      // The manifest is removed in the same commit that publishes pointers.
      // A single snapshot sees the active manifest or the published result.
      // An abandoned lease can never re-acquire its immutable names.
      const held = await queryOne(
        database,
        `SELECT 1 FROM envelopes WHERE id = $1
          AND (signed_pdf_key = $2 OR evidence_key = $3)
        UNION ALL
        SELECT 1 FROM envelope_documents WHERE signed_pdf_key=$2 OR evidence_key=$3
        UNION ALL
        SELECT 1 FROM finalization_document_checkpoints WHERE $2=ANY(storage_keys)
        UNION ALL
        SELECT 1 FROM finalization_attempts WHERE lease_token = $4 AND $2 = ANY(storage_keys)
        LIMIT 1`,
        [attempt.envelopeId, key, attempt.internalKey, attempt.leaseToken],
      );
      if (held) {
        await database.query(
          "UPDATE pending_file_deletions SET last_tried_at = $2 WHERE storage_key = $1",
          [key, getCurrentUnixTimestamp()],
        );
        return false;
      }
    }
    // A restore can attach a previously retired key to another record while
    // storage is down. Its new owner takes responsibility for eventual cleanup.
    if (!(await referencedStorageKeys(database, [key])).has(key))
      await storageService.deleteObject(key);
    await database.query(
      `DELETE FROM pending_file_deletions WHERE storage_key = $1`,
      [key],
    );

    return true;
  } catch (error) {
    console.error(
      `Failed to delete stored file ${key}; it stays queued for the next cleanup:`,
      error,
    );
    // To the back of the queue, so that files which keep failing do not
    // stop the cleanup from reaching the others.
    await database
      .query(`UPDATE ${queue} SET last_tried_at = $2 WHERE storage_key = $1`, [
        key,
        getCurrentUnixTimestamp(),
      ])
      .catch((updateError: unknown) => {
        console.error(
          `Failed to note the failed deletion of stored file ${key}:`,
          updateError,
        );
      });

    return false;
  }
}

async function retryPendingFiles(
  database: DbExecutor,
  storageService: StorageService,
  limit = PENDING_FILE_DELETIONS_PER_SWEEP,
): Promise<{ done: number; failures: string[] }> {
  const pending = await queryMany<{
    storageKey: string;
    guarded: boolean;
  }>(
    database,
    `
      SELECT storage_key AS "storageKey", guarded
      FROM (
        SELECT storage_key, queued_at, last_tried_at, false AS guarded FROM pending_file_deletions
        UNION ALL
        SELECT storage_key, queued_at, last_tried_at, true AS guarded FROM pending_finalization_output_deletions
      ) AS pending
      ORDER BY last_tried_at ASC NULLS FIRST, queued_at ASC, storage_key ASC
      LIMIT $1
    `,
    [limit],
  );
  let done = 0;
  const failures: string[] = [];

  for (const { storageKey, guarded } of pending) {
    const queue = guarded
      ? "pending_finalization_output_deletions"
      : "pending_file_deletions";
    if (await deletePendingFile(storageKey, database, storageService, queue)) {
      done += 1;
    } else {
      failures.push(storageKey);
    }
  }

  return { done, failures };
}

/** Tries the queued file deletions, least recently tried first. */
export async function deletePendingFiles(
  database: DbExecutor,
  storageService: StorageService,
  limit = PENDING_FILE_DELETIONS_PER_SWEEP,
): Promise<number> {
  const { done } = await retryPendingFiles(database, storageService, limit);

  return done;
}

/** Deletes these envelopes and their stored files. Returns how many went. */
export async function deleteEnvelopesAndFiles(
  envelopeIds: readonly string[],
  database: DbExecutor = getDb(),
  storageService: StorageService = createStorageService(),
  options?: {
    afterDeleteRows?: (tx: DbExecutor) => Promise<void>;
  },
): Promise<number> {
  if (envelopeIds.length === 0) {
    if (options?.afterDeleteRows) {
      await options.afterDeleteRows(database);
    }

    return 0;
  }

  const deleteRows = async (tx: DbExecutor) => {
    const envelopes = await queryMany<{ id: string }>(
      tx,
      "SELECT id FROM envelopes WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
      [envelopeIds],
    );
    const files = new Map<string, string>();
    for (const { id } of envelopes) {
      for (const key of await listEnvelopeStorageKeys(id, tx))
        files.set(key, id);
    }
    const deleted = await tx.query(
      "DELETE FROM envelopes WHERE id = ANY($1::text[])",
      [envelopeIds],
    );
    if (options?.afterDeleteRows) await options.afterDeleteRows(tx);
    return {
      count: deleted.rowCount ?? 0,
      keys: await queueRetiredFiles(files, getCurrentUnixTimestamp(), tx),
    };
  };
  const { count, keys } = isPool(database)
    ? await withTransaction(deleteRows, database)
    : await deleteRows(database);
  // An external transaction owns its commit. Its durable queue is drained by the sweeper.
  if (isPool(database))
    for (const key of keys)
      await deleteRetiredFile(key, database, storageService);
  return count;
}

export async function runRetentionSweep({
  database = getDb(),
  emailService,
  now = getCurrentUnixTimestamp(),
  storageService = createStorageService(),
}: {
  database?: DbExecutor;
  emailService?: EmailService;
  now?: number;
  storageService?: StorageService;
} = {}): Promise<RetentionSweepSummary> {
  const staleBefore = now - STALE_DRAFT_RETENTION_DAYS * DAY_IN_SECONDS;
  const staleDrafts = await listStaleDraftEnvelopes(staleBefore, database);
  const dueAccountClosures = await listDueAccountClosureRequests(now, database);
  const summary: RetentionSweepSummary = {
    accountPurgeFailures: [],
    accountsPurged: 0,
    draftDeletionFailures: [],
    draftsDeleted: 0,
    expiredRecipientDownloadTokensDeleted: 0,
    finishedEnvelopeDeletionFailures: [],
    finishedEnvelopesDeleted: 0,
    finishedEnvelopeWarningsSent: 0,
    pendingFileDeletionFailures: [],
    pendingFileDeletionsDone: 0,
    providerSigningSessionsEnded: 0,
    ranAt: now,
  };

  const pendingFileResults = await retryPendingFiles(database, storageService);

  summary.pendingFileDeletionsDone = pendingFileResults.done;
  summary.pendingFileDeletionFailures = pendingFileResults.failures;

  summary.expiredRecipientDownloadTokensDeleted =
    await deleteExpiredRecipientDownloadTokens(now, database);
  summary.providerSigningSessionsEnded = await endAbandonedProviderSessions(
    now,
    database,
    storageService,
  );

  for (const envelope of staleDrafts) {
    try {
      const result = await purgeStaleDraftEnvelope(
        envelope,
        now,
        database,
        storageService,
      );

      if (result.deleted) {
        summary.draftsDeleted += 1;

        if (result.filesLeft) {
          summary.draftDeletionFailures.push(envelope.id);
        }
      }
    } catch (error) {
      summary.draftDeletionFailures.push(envelope.id);
      console.error(
        `Retention cleanup failed for draft envelope ${envelope.id}:`,
        error,
      );
    }
  }

  for (const closureRequest of dueAccountClosures) {
    try {
      const result = await purgeQueuedAccount(
        closureRequest.userId,
        now,
        database,
        storageService,
      );

      if (result.purged) {
        summary.accountsPurged += 1;

        if (result.filesLeft) {
          summary.accountPurgeFailures.push(closureRequest.userId);
        }
      }
    } catch (error) {
      summary.accountPurgeFailures.push(closureRequest.userId);
      console.error(
        `Retention cleanup failed for account ${closureRequest.userId}:`,
        error,
      );
    }
  }

  const durable = isDurableJobsEnabled();
  const policy = durable ? await readRetentionPolicy(database) : null;
  const retentionDays = durable
    ? policy?.days
    : (await readStoredSettings(database))?.retentionDays;

  if (retentionDays) {
    let service = emailService;

    await applyRetentionPeriod(
      retentionDays,
      policy,
      now,
      database,
      storageService,
      () => (service ??= createEmailService()),
      emailService,
      summary,
    );
  }

  return summary;
}
