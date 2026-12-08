import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  deletePendingFile,
  deleteRetiredFile,
  retireProviderRevision,
} from "./retention.ts";
import {
  registerDraftSources,
  lockDraftSources,
  clearDraftStorageIntent,
  abandonDraftSources,
} from "./draft-storage-recovery.ts";
import {
  getDb,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "./db/connection.ts";
import { findSignatures, fillSignature } from "./services/pdf-incremental.ts";
import {
  prepareRevisionZero,
  prepareSignerRevision,
} from "./services/pdf-revision.ts";
import { requestDocumentTimestamp, sha256Hex } from "./services/pdf-seal.ts";
import {
  decryptPrivateKey,
  encryptPrivateKey,
  secretKeyFor,
} from "./services/seal-identity.ts";
import {
  addSignatureTimestamp,
  certificateMatchesName,
  checkSignerSignature,
  SignerSignatureError,
  type SignatureLevel,
} from "./services/signer-cms.ts";
import {
  signingProviderById,
  SigningProviderError,
  type ProviderData,
} from "./services/signing-providers.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import { buildSignerRevisionKey } from "./services/storage-keys.ts";
import type { SignerCheckMethod } from "./signer-checks.ts";
import {
  prepareSignerSubmission,
  submitSigningForToken,
  SigningMutationError,
  type SigningRequestMeta,
} from "./signing.ts";
import { readEnv, resolveAppUrl, type EnvSource } from "./utils/env.ts";

// Signing with a certificate in the signer's own name (eIDAS AdES or QES).
//
// 1. start: the signer fills in their fields as usual and presses Continue.
//    Their submission is checked as a submit would be, their revision of the
//    PDF is prepared on top of the last one (see pdf-revision.ts), and the
//    provider is given its hash. The signer goes to the provider.
// 2. resume: the provider sends the signer back here. Its signature is
//    checked against the revision's hash (signer-cms.ts), put into the
//    revision, and the submission is saved with that revision, exactly as a
//    submit saves it. The last signer's revision becomes the signed PDF.
//
// The session keeps what the signer submitted, their signing link and the
// provider's working state, encrypted, for at most SESSION_SECONDS.

const SESSION_SECONDS = 30 * 60;
const SECRET_CONTEXT = "signudoc/provider-session/v1";

export const PROVIDER_RETURN_PATH = "/api/signing/provider/return";

type SessionSecret = {
  providerData: ProviderData;
  submission: unknown;
  token: string;
};

type EnvelopeStatus = "completed" | "declined" | "draft" | "sent" | "voided";

type SessionRow = {
  userId: string;
  sourcePdfKey: string;
  documentId: string;
  baseSha256: string | null;
  contentDigest: string;
  envelopeId: string;
  envelopeStatus: EnvelopeStatus;
  envelopeTitle: string;
  expiresAt: number;
  id: string;
  level: SignatureLevel;
  provider: string;
  revisionKey: string;
  secretData: string;
  /** The name the document was sent to this signer under. */
  signerName: string;
  signerStillActive: boolean;
  state: "completed" | "failed" | "pending" | "signing";
  submittedAt: number;
};

/** Why a signer is sent back to the signing page, as the page shows it. */
export type ProviderSigningProblem =
  "cancelled" | "expired" | "failed" | "name";

export class ProviderSigningError extends Error {
  readonly problem: ProviderSigningProblem;
  readonly token: string | null;

  constructor(
    message: string,
    problem: ProviderSigningProblem,
    token: string | null,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ProviderSigningError";
    this.problem = problem;
    this.token = token;
  }
}

function sealSecret(secret: SessionSecret, env: EnvSource): string {
  return encryptPrivateKey(
    JSON.stringify(secret),
    secretKeyFor(SECRET_CONTEXT, env),
  );
}

function openSecret(value: string, env: EnvSource): SessionSecret | null {
  const json = decryptPrivateKey(value, secretKeyFor(SECRET_CONTEXT, env));

  return json ? (JSON.parse(json) as SessionSecret) : null;
}

function returnUrlFor(env: EnvSource): string {
  const appUrl = resolveAppUrl(env);

  if (!appUrl) {
    throw new SigningMutationError(
      "Signing with a provider needs the install's public address (APP_URL).",
      503,
    );
  }

  return new URL(PROVIDER_RETURN_PATH, appUrl).toString();
}

function signatureFieldName(name: string, index: number): string {
  // Dots separate the parts of a field's name in a PDF form.
  return `Signature ${String(index + 1)} - ${name.replace(/\./g, " ").slice(0, 80)}`;
}

/**
 * Prepares the signer's revision and sends them to the provider. Returns
 * where to send the signer's browser.
 */
export async function startProviderSigning(
  token: string,
  input: unknown,
  {
    database = getDb(),
    env = process.env,
    language = null,
    storageService = createStorageService(),
    verifiedMethods = [],
  }: {
    database?: DbPool;
    env?: EnvSource;
    language?: string | null;
    storageService?: StorageService;
    verifiedMethods?: readonly SignerCheckMethod[];
  } = {},
): Promise<{ redirectUrl: string }> {
  const prepared = await prepareSignerSubmission(token, input, {
    database,
    verifiedMethods,
  });
  const { context, document, submittedAt } = prepared;
  const level = context.envelope.signatureLevel as SignatureLevel;
  const provider = signingProviderById(
    context.envelope.signatureProvider ?? "",
    env,
  );

  if (!provider) {
    throw new SigningMutationError(
      "The signing provider this document was sent with is not set up any more. Ask the sender to send it again.",
      503,
    );
  }

  const returnUrl = returnUrlFor(env);
  let base: Uint8Array;

  if (document.providerRevisionKey) {
    base = (await storageService.getObject(document.providerRevisionKey)).body;

    if (sha256Hex(base) !== document.providerRevisionSha256) {
      throw new SigningMutationError(
        "The signed document stored for this envelope has changed. Ask the sender for help.",
        500,
      );
    }
  } else {
    const source = (await storageService.getObject(document.sourcePdfKey)).body;

    if (sha256Hex(source) !== document.sourcePdfHash) {
      throw new SigningMutationError(
        "The stored document no longer matches the one that was sent for signing.",
        500,
      );
    }

    base = await prepareRevisionZero(source);
  }

  const signer = context.signer;
  const revision = await prepareSignerRevision(base, {
    fields: prepared.signerFields,
    images: prepared.images,
    pages: context.pages.filter((page) => page.documentId === document.id),
    signature: {
      fieldName: signatureFieldName(signer.name, prepared.signerIndex),
      name: signer.name,
      reason:
        level === "qualified"
          ? "Qualified electronic signature"
          : "Advanced electronic signature",
      signingTime: new Date(submittedAt * 1000),
    },
  });
  const sessionId = randomBytes(24).toString("base64url");
  const revisionKey = buildSignerRevisionKey({
    envelopeId: context.envelope.id,
    sessionId,
    sourcePdfKey: document.sourcePdfKey,
    userId: context.envelope.userId,
  });

  let step;

  try {
    step = await provider.start({
      contentDigest: revision.digest,
      documentName:
        context.documents.length === 1
          ? context.envelope.title
          : document.sourcePdfFilename,
      language,
      level,
      returnUrl,
      signer: { email: signer.email, name: signer.name },
      state: sessionId,
    });
  } catch (error) {
    console.error(`[signing] ${provider.name} refused to start:`, error);
    throw new SigningMutationError(
      `${provider.name} could not start the signature. Try again in a moment.`,
      502,
    );
  }

  const now = Math.floor(Date.now() / 1000);
  // The provider only needs the digest. Register the local key before the
  // first PUT so a crash or an uncertain acknowledgement always has an owner.
  await registerDraftSources(database, sessionId, [revisionKey]);
  let retired: string[];
  try {
    retired = await withTransaction(async (tx) => {
      await lockProviderEnvelope(tx, context.envelope.id);
      await lockDraftSources(tx, sessionId);
      const earlier = await tx.query<{ revisionKey: string }>(
        `
      UPDATE provider_signing_sessions
      SET state = 'failed', secret_data = ''
      WHERE signer_id = $1 AND state = 'pending'
      RETURNING revision_key AS "revisionKey"
    `,
        [signer.id],
      );

      await tx.query(
        `
      INSERT INTO provider_signing_sessions (
        id, envelope_id, signer_id, provider, level, state, base_sha256,
        revision_key, content_digest, secret_data, submitted_at, created_at,
        expires_at, document_id
      )
      VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, $11, $12, $13)
    `,
        [
          sessionId,
          context.envelope.id,
          signer.id,
          provider.id,
          level,
          document.providerRevisionSha256 ?? null,
          revisionKey,
          revision.digest.toString("hex"),
          sealSecret(
            { providerData: step.data, submission: input, token },
            env,
          ),
          submittedAt,
          now,
          now + SESSION_SECONDS,
          document.id,
        ],
      );

      await storageService.putObject({
        body: revision.bytes,
        contentType: "application/pdf",
        key: revisionKey,
      });

      await clearDraftStorageIntent(tx, sessionId);
      const retiredKeys: string[] = [];
      for (const row of earlier.rows) {
        const key = await retireProviderRevision(
          tx,
          context.envelope.id,
          row.revisionKey,
        );
        if (key) retiredKeys.push(key);
      }
      return retiredKeys;
    }, database);
  } catch (error) {
    for (const key of await abandonDraftSources(database, sessionId))
      await deletePendingFile(key, database, storageService);
    throw error;
  }
  // Only one trip to the provider at a time: an earlier one, in another tab,
  // can no longer finish.
  for (const key of retired)
    await deleteRetiredFile(key, database, storageService);

  return { redirectUrl: step.redirectUrl };
}

async function lockProviderEnvelope(tx: DbExecutor, envelopeId: string) {
  const row = await tx.query(
    "SELECT id FROM envelopes WHERE id=$1 AND status='sent' FOR NO KEY UPDATE",
    [envelopeId],
  );
  if (!row.rowCount)
    throw new SigningMutationError(
      "This envelope is no longer available for signing.",
      409,
    );
}

/** A signature by a certificate in someone else's name. */
class SignerNameError extends SignerSignatureError {
  constructor(message: string) {
    super(message);
    this.name = "SignerNameError";
  }
}

function alreadyClaimed(token: string): ProviderSigningError {
  return new ProviderSigningError(
    "This signing session is already being completed.",
    "expired",
    token,
  );
}

/**
 * Where to send a signer who revisits or reloads a provider return URL for a
 * session whose signature was already committed. Secrets were cleared on
 * commit, so this uses the non-secret done route and reflects the envelope's
 * current state if it was later voided or declined.
 */
export function completedProviderReturnRedirectPath(session: {
  signerStillActive?: boolean;
  envelopeStatus: EnvelopeStatus;
  envelopeTitle: string;
}): string {
  const searchParams = new URLSearchParams();

  if (
    session.envelopeStatus === "voided" ||
    session.envelopeStatus === "declined"
  ) {
    searchParams.set("status", session.envelopeStatus);
  } else if (session.envelopeStatus === "sent" && session.signerStillActive) {
    searchParams.set("status", "document-signed");
  } else {
    searchParams.set("title", session.envelopeTitle);
  }

  return `/sign/completed/done?${searchParams.toString()}`;
}

/**
 * Ends a session that will not finish, if it is still in the state the
 * caller saw (`signing` only for the return that claimed it), and deletes
 * its revision and its secrets.
 */
async function failSession(
  session: SessionRow,
  database: DbPool,
  storageService: StorageService,
  from: "pending" | "signing",
) {
  const retired = await withTransaction(async (tx) => {
    const failed = await tx.query(
      `
      UPDATE provider_signing_sessions
      SET state = 'failed', secret_data = ''
      WHERE id = $1 AND state = $2
    `,
      [session.id, from],
    );

    return failed.rowCount
      ? retireProviderRevision(tx, session.envelopeId, session.revisionKey)
      : null;
  }, database);
  if (retired) await deleteRetiredFile(retired, database, storageService);
}

function signedContentDigest(bytes: Uint8Array): Buffer {
  const signature = findSignatures(bytes).at(-1)!;
  const [, firstLength, restStart, restLength] = signature.byteRange;

  return createHash("sha256")
    .update(bytes.subarray(0, firstLength))
    .update(bytes.subarray(restStart, restStart + restLength))
    .digest();
}

/**
 * The signer is back from the provider. Either they are sent on to its next
 * step, or the signature is checked and the submission saved. Returns where
 * to send the signer's browser.
 */
export async function resumeProviderSigning(
  sessionId: string,
  query: URLSearchParams,
  {
    database = getDb(),
    env = process.env,
    requestMeta = {},
    storageService = createStorageService(),
    verifiedMethodsFor,
  }: {
    database?: DbPool;
    env?: EnvSource;
    requestMeta?: SigningRequestMeta;
    storageService?: StorageService;
    /** The signer checks this browser has passed for the signing link. */
    verifiedMethodsFor: (token: string) => readonly SignerCheckMethod[];
  },
): Promise<{ redirectPath: string } | { redirectUrl: string }> {
  const session = await queryOne<SessionRow>(
    database,
    `
      SELECT
        sessions.id,
        sessions.envelope_id AS "envelopeId",
        sessions.document_id AS "documentId",
        d.source_pdf_key AS "sourcePdfKey",
        envelopes.user_id AS "userId",
        envelopes.status AS "envelopeStatus",
        envelopes.title AS "envelopeTitle",
        sessions.provider,
        sessions.level,
        sessions.state,
        sessions.base_sha256 AS "baseSha256",
        sessions.revision_key AS "revisionKey",
        sessions.content_digest AS "contentDigest",
        sessions.secret_data AS "secretData",
        sessions.submitted_at AS "submittedAt",
        sessions.expires_at AS "expiresAt",
        signers.status='notified' AS "signerStillActive",
        signers.name AS "signerName"
      FROM provider_signing_sessions AS sessions
      JOIN envelope_documents d ON d.id=sessions.document_id AND d.envelope_id=sessions.envelope_id
      JOIN signers ON signers.id = sessions.signer_id
      JOIN envelopes ON envelopes.id = sessions.envelope_id
      WHERE sessions.id = $1
    `,
    [sessionId],
  );

  if (!session) {
    throw new ProviderSigningError(
      "This signing session is not known here.",
      "expired",
      null,
    );
  }

  // This trip's signature is already committed (and its secrets were cleared
  // in the commit transaction). Revisiting or reloading the provider return
  // URL leaves everything untouched and confirms the completed attempt.
  if (session.state === "completed") {
    return { redirectPath: completedProviderReturnRedirectPath(session) };
  }

  const secret = openSecret(session.secretData, env);

  if (!secret) {
    throw new ProviderSigningError(
      "This signing session is not known here.",
      "expired",
      null,
    );
  }

  // Another return for this session (a reload, or the provider calling back
  // twice) is finishing it. Leave it to finish: failing the session here
  // would delete the revision it is saving.
  if (session.state === "signing") {
    throw alreadyClaimed(secret.token);
  }

  if (
    session.state !== "pending" ||
    session.expiresAt < Math.floor(Date.now() / 1000)
  ) {
    await failSession(session, database, storageService, "pending");
    throw new ProviderSigningError(
      "This signing session has ended.",
      "expired",
      secret.token,
    );
  }

  // Each return claims the session before the provider is asked anything,
  // so the provider's one-time code is used once, and only the return that
  // claimed the session can fail it. A return that loses the claim stops
  // here and changes nothing.
  const claimed = await database.query(
    `
      UPDATE provider_signing_sessions
      SET state = 'signing'
      WHERE id = $1 AND state = 'pending'
    `,
    [session.id],
  );

  if (claimed.rowCount !== 1) {
    const latest = await queryOne<{
      envelopeStatus: EnvelopeStatus;
      envelopeTitle: string;
      state: SessionRow["state"];
      signerStillActive: boolean;
    }>(
      database,
      `
        SELECT
          sessions.state,
          signers.status='notified' AS "signerStillActive",
          envelopes.status AS "envelopeStatus",
          envelopes.title AS "envelopeTitle"
        FROM provider_signing_sessions AS sessions
        JOIN signers ON signers.id = sessions.signer_id
        JOIN envelopes ON envelopes.id = sessions.envelope_id
        WHERE sessions.id = $1
      `,
      [session.id],
    );

    if (latest?.state === "completed") {
      return { redirectPath: completedProviderReturnRedirectPath(latest) };
    }

    throw alreadyClaimed(secret.token);
  }

  const provider = signingProviderById(session.provider, env);

  if (!provider) {
    await failSession(session, database, storageService, "signing");
    throw new ProviderSigningError(
      "The signing provider is not set up any more.",
      "failed",
      secret.token,
    );
  }

  const contentDigest = Buffer.from(session.contentDigest, "hex");
  let step;

  try {
    step = await provider.resume({
      contentDigest,
      data: secret.providerData,
      query,
      returnUrl: returnUrlFor(env),
      state: session.id,
    });
  } catch (error) {
    await failSession(session, database, storageService, "signing");
    console.error(`[signing] ${provider.name} did not sign:`, error);
    throw new ProviderSigningError(
      error instanceof SigningProviderError ? error.message : "Signing failed.",
      query.get("error") || /cancel/i.test(String(error))
        ? "cancelled"
        : "failed",
      secret.token,
      { cause: error },
    );
  }

  if (step.kind === "redirect") {
    // On to the provider's next step; the session waits for the next return.
    await database.query(
      `
        UPDATE provider_signing_sessions
        SET secret_data = $1, state = 'pending'
        WHERE id = $2 AND state = 'signing'
      `,
      [sealSecret({ ...secret, providerData: step.data }, env), session.id],
    );

    return { redirectUrl: step.redirectUrl };
  }

  let signedIntentId: string | undefined;
  try {
    const checked = checkSignerSignature(step.cms, contentDigest, {
      level: session.level,
    });

    // The signature has to be the invited signer's own: a signing link
    // passed to someone else does not let them sign in their name.
    if (!certificateMatchesName(checked.certificate, session.signerName)) {
      throw new SignerNameError(
        `The certificate is in the name of ${checked.subject}, not ${session.signerName}, who this document was sent to.`,
      );
    }
    const timestampUrl = readEnv(env, "SEAL_TIMESTAMP_URL");
    let cms = step.cms;
    let timestamped = checked.timestamped;

    // A signature timestamp (PAdES B-T) proves when the signer signed. The
    // provider usually adds one; when it did not, the install's own
    // time-stamping service can.
    if (!timestamped && timestampUrl) {
      try {
        cms = await addSignatureTimestamp(cms, (imprint) =>
          requestDocumentTimestamp(imprint, timestampUrl),
        );
        timestamped = true;
      } catch (error) {
        console.warn("[signing] The signature timestamp failed:", error);
      }
    }

    const prepared = (await storageService.getObject(session.revisionKey)).body;

    if (!signedContentDigest(prepared).equals(contentDigest)) {
      throw new SignerSignatureError(
        "The prepared document changed while the signer was away.",
      );
    }

    const signed = fillSignature(prepared, cms);
    const signedSha256 = sha256Hex(signed);

    signedIntentId = randomUUID();
    const signedKey = buildSignerRevisionKey({
      envelopeId: session.envelopeId,
      userId: session.userId,
      sourcePdfKey: session.sourcePdfKey,
      sessionId: signedIntentId,
    });
    await registerDraftSources(database, signedIntentId, [signedKey]);

    const result = await submitSigningForToken(
      secret.token,
      secret.submission,
      {
        database,
        providerSignature: {
          baseSha256: session.baseSha256,
          preparedKey: session.revisionKey,
          signedIntentId,
          documentId: session.documentId,
          evidence: {
            certificateIssuer: checked.issuer,
            certificateSerialNumber: checked.serialNumber,
            certificateSubject: checked.subject,
            certificateValidTo: Math.floor(checked.validTo.getTime() / 1000),
            level: session.level,
            method: step.method ?? null,
            provider: provider.name,
            qualified: checked.qualified,
            timestamped,
          },
          revision: {
            bytes: signed,
            key: signedKey,
            sha256: signedSha256,
          },
          sessionId: session.id,
          submittedAt: session.submittedAt,
        },
        requestMeta,
        storageService,
        verifiedMethods: verifiedMethodsFor(secret.token),
      },
    );

    return { redirectPath: result.redirectPath };
  } catch (error) {
    if (signedIntentId) {
      const abandoned = await abandonDraftSources(database, signedIntentId);
      for (const key of abandoned)
        await deletePendingFile(key, database, storageService);
    }
    await failSession(session, database, storageService, "signing");

    if (error instanceof SignerSignatureError) {
      console.error("[signing] The provider's signature was refused:", error);
      throw new ProviderSigningError(
        error.message,
        error instanceof SignerNameError ? "name" : "failed",
        secret.token,
        { cause: error },
      );
    }

    throw new ProviderSigningError(
      error instanceof Error ? error.message : "Signing failed.",
      "failed",
      secret.token,
      { cause: error },
    );
  }
}
