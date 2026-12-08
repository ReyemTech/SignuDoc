import { collectCompletionFiles } from "../completion-files.ts";
import {
  listEnvelopeDocuments,
  publishDocumentOutput,
  type DocumentOutput,
} from "../envelope-documents.ts";
import {
  queryOne,
  withTransaction,
  type TransactionPool,
} from "../db/connection.ts";
import { recordAuditEvent } from "../services/audit.ts";
import { readBrandLogo } from "../brand-logo.ts";
import {
  createPublicVerificationToken,
  hashPublicVerificationToken,
} from "../public-verification.ts";
import { getBranding } from "../settings.ts";
import {
  finalizeEnvelopeDocument,
  readVerifiedDocumentOutput,
  StoredPdfMismatchError,
  loadInstallSealer,
} from "../services/pdf-finalize.ts";
import { sha256Hex } from "../services/pdf-seal.ts";
import { buildFinalizationAttemptKeys } from "../services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { enqueueCompletionEmails } from "../signing.ts";
import type { EnvSource } from "../utils/env.ts";
import {
  completeRecoveryJob,
  RecoveryJobError,
  type ClaimedRecoveryJob,
} from "./jobs.ts";
import {
  finalizationDocuments,
  finalizationPayload,
} from "./finalization-payload.ts";

type Checkpoint = {
  lease_token: string;
  signed_sha: string;
  evidence_sha: string;
  recipient_sha: string;
};

export async function processFinalizationJob(
  job: ClaimedRecoveryJob,
  {
    database,
    env,
    signal,
    storageService: injectedStorage,
  }: {
    database: TransactionPool;
    env: EnvSource;
    signal: AbortSignal;
    storageService?: StorageService;
  },
) {
  const result = finalizationPayload.safeParse(job.payload);
  if (
    !result.success ||
    result.data.envelope.id !== job.envelopeId ||
    result.data.envelope.userId !== job.userId
  )
    throw new RecoveryJobError("payload_invalid", true);
  const payload = result.data;
  const verificationToken =
    payload.publicVerificationToken ?? createPublicVerificationToken().token;
  const storageService =
    injectedStorage ?? createStorageService({ env, signal });
  // A v1 job predates document IDs. Its one document can have an ID
  // different from the envelope after a restore or migration.
  const legacyDocuments =
    payload.version === 1
      ? await listEnvelopeDocuments(database, payload.envelope.id)
      : null;
  if (legacyDocuments && legacyDocuments.length !== 1)
    throw new RecoveryJobError("finalization_artifact_mismatch", true);
  const documents = finalizationDocuments(payload, legacyDocuments?.[0].id);
  const identity = {
    envelopeId: payload.envelope.id,
    userId: payload.envelope.userId,
  };
  const plans = documents.map((document) => ({
    document,
    keys: buildFinalizationAttemptKeys({
      ...identity,
      attemptId: job.leaseToken,
      documentId: payload.version === 2 ? document.id : undefined,
    }),
  }));
  const registered = await database.query(
    `WITH owned AS (
       SELECT id FROM recovery_jobs WHERE id = $1 AND state = 'running'
         AND lease_token = $2 AND lease_expires_at > clock_timestamp() FOR UPDATE
     )
     INSERT INTO finalization_attempts (job_id, lease_token, storage_keys)
     SELECT id, $2, $3 FROM owned`,
    [job.id, job.leaseToken, plans.flatMap((p) => Object.values(p.keys))],
  );
  if (!registered.rowCount) return;

  const hashes = new Map(
    payload.images.map((image) => [image.key, image.sha256]),
  );
  for (const doc of documents) {
    hashes.set(doc.sourcePdfKey, doc.sourcePdfHash);
    if (doc.providerRevisionKey && doc.providerRevisionSha256)
      hashes.set(doc.providerRevisionKey, doc.providerRevisionSha256);
  }
  const storage: StorageService = {
    ...storageService,
    async getObject(key) {
      signal.throwIfAborted();
      const object = await storageService.getObject(key);
      if (sha256Hex(object.body) !== hashes.get(key))
        throw new RecoveryJobError("finalization_artifact_mismatch", true);
      return object;
    },
    async putObject(input) {
      return withTransaction(async (tx) => {
        const active = await queryOne(
          tx,
          `SELECT job_id FROM finalization_attempts
             WHERE job_id = $1 AND lease_token = $2 AND $3 = ANY(storage_keys)
             FOR SHARE`,
          [job.id, job.leaseToken, input.key],
        );
        if (!active) throw new RecoveryJobError("stale_payload");
        signal.throwIfAborted();
        // Free the manifest lock and its pool slot well before the 120s lease.
        const uploadSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(25_000),
        ]);
        return storageService.putObject({ ...input, signal: uploadSignal });
      }, database);
    },
  };
  const branding =
    payload.version === 2 ? payload.branding : await getBranding(env, database);
  const brandLogo =
    payload.version === 2
      ? payload.brandLogo && {
          ...payload.brandLogo,
          bytes: Buffer.from(payload.brandLogo.base64, "base64"),
        }
      : branding.hosted
        ? null
        : await readBrandLogo(database);
  const pdfEnv =
    payload.version === 2
      ? { ...env, APP_URL: payload.verificationOrigin }
      : env;
  const seal = await loadInstallSealer({
    database,
    env: pdfEnv,
    signal,
    branding,
  });
  const outputs: DocumentOutput[] = [];
  const files = collectCompletionFiles(documents, payload.envelope);
  for (const { document, keys } of plans) {
    signal.throwIfAborted();
    const checkpoint =
      payload.version === 2
        ? await queryOne<Checkpoint>(
            database,
            `SELECT lease_token, signed_sha, evidence_sha, recipient_sha
       FROM finalization_document_checkpoints WHERE job_id=$1 AND document_id=$2`,
            [job.id, document.id],
          )
        : null;
    let output: DocumentOutput;
    if (checkpoint) {
      const savedKeys = buildFinalizationAttemptKeys({
        ...identity,
        documentId: document.id,
        attemptId: checkpoint.lease_token,
      });
      output = {
        signedPdf: {
          key: savedKeys.signedPdf,
          sha256: checkpoint.signed_sha,
        },
        certificate: {
          key: savedKeys.certificate,
          sha256: checkpoint.evidence_sha,
        },
        recipientCertificate: {
          key: savedKeys.recipientCertificate,
          sha256: checkpoint.recipient_sha,
        },
      };
    } else {
      // Provider PDFs already contain their drawn appearances.
      if (document.providerRevisionKey) {
        for (const field of payload.fields) {
          if (
            field.imageKey &&
            (payload.version === 1 || field.documentId === document.id)
          )
            await storage.getObject(field.imageKey);
        }
      }
      const artifacts = await finalizeEnvelopeDocument(
        document,
        {
          ...payload,
          publicVerificationToken: verificationToken,
        },
        {
          generatedAt: payload.generatedAt,
          keys,
          seal,
          branding,
          brandLogo,
          storageService: storage,
          env: pdfEnv,
          signal,
        },
        payload.version === 1,
      );
      output = {
        signedPdf: {
          key: artifacts.signedPdf.key,
          sha256: artifacts.signedPdf.sha256,
        },
        certificate: {
          key: artifacts.certificate.key,
          sha256: artifacts.certificate.sha256,
        },
        recipientCertificate: {
          key: artifacts.recipientCertificate.key,
          sha256: artifacts.recipientCertificate.sha256,
        },
      };
    }
    // Compare the stored bytes even on restart. A cached key alone is not proof
    // of the contents that will be published on the verification record.
    try {
      const verified = await readVerifiedDocumentOutput(storageService, output);
      files.add(document.id, verified);
    } catch (error) {
      if (error instanceof StoredPdfMismatchError)
        throw new RecoveryJobError("finalization_artifact_mismatch", true);
      throw error;
    }
    if (payload.version === 2 && !checkpoint) {
      const saved = await database.query(
        `WITH owned AS (SELECT id FROM recovery_jobs WHERE id=$1 AND state='running'
             AND lease_token=$2 AND lease_expires_at>clock_timestamp() FOR UPDATE)
         INSERT INTO finalization_document_checkpoints(job_id,document_id,lease_token,storage_keys,signed_sha,evidence_sha,recipient_sha)
           SELECT id,$3,$2,$4,$5,$6,$7 FROM owned`,
        [
          job.id,
          job.leaseToken,
          document.id,
          Object.values(keys),
          output.signedPdf.sha256,
          output.certificate.sha256,
          output.recipientCertificate.sha256,
        ],
      );
      if (!saved.rowCount) return;
    }
    outputs.push(output);
  }
  const first = outputs[0];
  await completeRecoveryJob(job, {
    database,
    onCommit: async (tx) => {
      const current = await listEnvelopeDocuments(tx, payload.envelope.id);
      if (current.length !== documents.length)
        throw new RecoveryJobError("finalization_artifact_mismatch", true);
      for (const [index, doc] of documents.entries()) {
        const accepted = current[index];
        if (
          accepted.id !== doc.id ||
          accepted.sourcePdfKey !== doc.sourcePdfKey ||
          accepted.sourcePdfHash !== doc.sourcePdfHash ||
          accepted.providerRevisionKey !== doc.providerRevisionKey ||
          accepted.providerRevisionSha256 !== doc.providerRevisionSha256
        )
          throw new RecoveryJobError("finalization_artifact_mismatch", true);
        await publishDocumentOutput(
          tx,
          payload.envelope.id,
          accepted.id,
          outputs[index],
        );
      }
      const published = await tx.query(
        `UPDATE envelopes SET status = 'completed', finalization_pending = false,
           signed_pdf_key = $2, evidence_key = $3, completed_at = $4, updated_at = $4,
           signed_pdf_sha256 = $5, evidence_sha256 = $6, recipient_evidence_sha256 = $7,
           public_verification_token_hash = $8
         WHERE id = $1 AND status = 'sent' AND finalization_pending`,
        [
          job.envelopeId,
          first.signedPdf.key,
          first.certificate.key,
          payload.generatedAt,
          first.signedPdf.sha256,
          first.certificate.sha256,
          first.recipientCertificate.sha256,
          hashPublicVerificationToken(verificationToken),
        ],
      );
      if (!published.rowCount)
        throw new RecoveryJobError("envelope_not_ready", true);
      await recordAuditEvent(
        {
          actorType: "system",
          createdAt: payload.generatedAt,
          envelopeId: payload.envelope.id,
          event: "completed",
        },
        tx,
      );
      await enqueueCompletionEmails({
        database: tx,
        env,
        envelopeId: payload.envelope.id,
        envelopeTitle: payload.envelope.title,
        signers: payload.signers,
        copyRecipients: payload.copyRecipients,
        sender: payload.sender,
        files: files.files,
      });
    },
  });
}
