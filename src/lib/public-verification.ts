import {
  createStorageService,
  StorageObjectNotFoundError,
} from "./services/storage.ts";
import {
  createHash,
  createHmac,
  timingSafeEqual,
  randomBytes,
} from "node:crypto";

import { queryOne, getDb, type DbExecutor } from "./db/connection.ts";
import { getEnv, type EnvSource } from "./utils/env.ts";

export function createPublicVerificationToken(): {
  token: string;
  tokenHash: string;
} {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashPublicVerificationToken(token) };
}

export function hashPublicVerificationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function buildPublicVerificationUrl(
  token: string,
  env: EnvSource = process.env,
): string {
  const appUrl = getEnv(env).appUrl;
  if (!appUrl)
    throw new Error("APP_URL is required for public verification links.");
  return new URL(
    `/verify/envelope/${encodeURIComponent(token)}`,
    appUrl,
  ).toString();
}

/** The packet PDFs expose only their own derived token. The envelope hash
 * stays on the server so learning one URL cannot authorize a sibling ID. */
function documentToken(
  masterHash: string,
  envelopeId: string,
  documentId: string,
) {
  return createHmac("sha256", Buffer.from(masterHash, "hex"))
    .update(
      JSON.stringify([
        "signudoc/document-verification/v1",
        envelopeId,
        documentId,
      ]),
    )
    .digest("base64url");
}

export function buildDocumentVerificationUrl(
  master: string,
  envelopeId: string,
  documentId: string,
  env: EnvSource = process.env,
) {
  const url = new URL(
    buildPublicVerificationUrl(
      documentToken(
        hashPublicVerificationToken(master),
        envelopeId,
        documentId,
      ),
      env,
    ),
  );
  url.searchParams.set("envelopeId", envelopeId);
  url.searchParams.set("documentId", documentId);
  return url.toString();
}

export type PublicEnvelopeVerification = {
  filename?: string;
  envelopeId?: string;
  documentId?: string;
  completedAt: number;
  signerCount: number;
  signedPdfSha256: string | null;
  status: "completed";
  title: string;
};

/** Read sequentially so a public verification request does not buffer a full PDF. */
export async function storedOutputHash(key: string): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    const { stream } = await createStorageService().getObjectStream(key);
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value);
      }
    } finally {
      reader.releaseLock();
    }
    return hash.digest("hex");
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) return null;
    throw error;
  }
}

export async function verifyEnvelopeToken(
  token: string,
  database: DbExecutor = getDb(),
  target: { envelopeId?: string | null; documentId?: string | null } = {},
): Promise<PublicEnvelopeVerification | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;

  if (target.envelopeId != null || target.documentId != null) {
    if (!target.envelopeId || !target.documentId) return null;
    const row = await queryOne<
      PublicEnvelopeVerification & {
        master: string;
        key: string;
        filename: string;
        sole: boolean;
      }
    >(
      database,
      `select e.title,e.status,e.completed_at as "completedAt",e.public_verification_token_hash as master,
         d.source_pdf_filename as filename,d.signed_pdf_key as key,d.signed_pdf_sha256 as "signedPdfSha256",
         not exists(select 1 from envelope_documents sibling where sibling.envelope_id=e.id and sibling.id<>d.id) as sole,
         (select count(*)::int from signers s where s.envelope_id=e.id and s.role='signer') as "signerCount"
       from envelopes e join envelope_documents d on d.envelope_id=e.id
       where e.id=$1 and d.id=$2 and e.status='completed' and e.completed_at is not null and e.public_verification_token_hash is not null and d.signed_pdf_key is not null and d.signed_pdf_sha256 is not null`,
      [target.envelopeId, target.documentId],
    );
    if (!row) return null;
    const expected = documentToken(
      row.master,
      target.envelopeId,
      target.documentId,
    );
    if (
      !timingSafeEqual(Buffer.from(token), Buffer.from(expected)) &&
      !(row.sole && hashPublicVerificationToken(token) === row.master)
    )
      return null;
    const computed = await storedOutputHash(row.key);
    if (!computed) return null;
    if (computed !== row.signedPdfSha256) return null;
    return {
      title: row.title,
      status: row.status,
      completedAt: row.completedAt,
      signerCount: row.signerCount,
      filename: row.filename,
      signedPdfSha256: computed,
      envelopeId: target.envelopeId,
      documentId: target.documentId,
    };
  }
  return queryOne<PublicEnvelopeVerification>(
    database,
    `
      SELECT e.title, e.status, e.completed_at AS "completedAt",
        e.signed_pdf_sha256 AS "signedPdfSha256",
        (SELECT count(*)::int FROM signers s
         WHERE s.envelope_id = e.id AND s.role = 'signer') AS "signerCount"
      FROM envelopes e
      WHERE e.public_verification_token_hash = $1
        AND (select count(*) from envelope_documents where envelope_id=e.id) <= 1
        AND e.status = 'completed'
        AND e.completed_at IS NOT NULL
      LIMIT 1
    `,
    [hashPublicVerificationToken(token)],
  );
}
