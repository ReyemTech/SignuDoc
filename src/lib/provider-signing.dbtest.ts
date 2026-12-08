import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

import { PDFDocument, StandardFonts } from "pdf-lib";
import pg from "pg";

import { replaceDbPoolForTests } from "./db/connection.ts";
import { afterStatement, openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import {
  correctSentEnvelopeSigner,
  changeEnvelopeDeadline,
  changeEnvelopeReminders,
  EnvelopeMutationError,
  getEnvelopeDetailDataForUser,
  getReviewEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
  voidSentEnvelope,
} from "./envelopes.ts";
import {
  ProviderSigningError,
  resumeProviderSigning,
  startProviderSigning,
} from "./provider-signing.ts";
import { enqueueEmail } from "./recovery/email.ts";
import { runRecoveryJobs } from "./recovery/worker.ts";
import { completeReadOnlyReviewForToken } from "./signing.ts";
import { getSenderEnvelopeDownload } from "./downloads.ts";
import { runEnvelopeSchedule } from "./envelope-schedule.ts";
import {
  AccountPurgeDeferredError,
  deleteEnvelopesAndFiles,
  runRetentionSweep,
} from "./retention.ts";
import { invalidateSettingsCache } from "./settings.ts";
import { type EmailService } from "./services/email.ts";
import { verifyAuditChain } from "./services/audit.ts";
import { findSignatures } from "./services/pdf-incremental.ts";
import { resetValidationCache } from "./services/pdf-ltv.ts";
import { resetSealIdentityCache } from "./services/seal-identity.ts";
import { startTestPki, type TestPki } from "./services/pki-test-support.ts";
import { checkSignerSignature } from "./services/signer-cms.ts";
import {
  followSigner,
  STAND_IN_CLIENT,
  startProviderStandIns,
  type ProviderStandIns,
} from "./services/signing-provider-test-support.ts";
import { issueSigningLink } from "./services/signing-links.ts";
import { getRecipientCertificateKey } from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import {
  declineSigningForToken,
  getSigningPayloadForToken,
  recordSignerConsent,
  SigningMutationError,
  submitSigningForToken,
} from "./signing.ts";

// Signatures in the signers' own names, through a signing provider, against
// a real Postgres: the sender's choice, each signer's trip to the provider
// and back, and the signed PDF with one signature per signer. The provider
// is the eID Easy stand-in, signing with certificates from the test CA.
// Run with `npm run test:db`.

const run = promisify(execFile);

let database: pg.Pool;
let storageDir: string;
let storageService: StorageService;
let pki: TestPki;
let standIns: ProviderStandIns;
const createdUsers: string[] = [];
const envBefore = new Map<string, string | undefined>();

function setEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (!envBefore.has(name)) {
      envBefore.set(name, process.env[name]);
    }

    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

before(async () => {
  database = await openTestDatabase();
  // The invitation email reads the install's name through the shared pool.
  globalThis.__signudocPgPool = database;
  storageDir = await mkdtemp(path.join(tmpdir(), "signudoc-provider-"));
  resetValidationCache();
  pki = await startTestPki();

  const signer = pki.issueSigner({
    commonName: "Qualified Signer",
    qualified: true,
  });

  standIns = await startProviderStandIns({
    chain: [signer.certificate, pki.caCertificate],
    privateKeyPem: signer.privateKeyPem,
  });
  setEnv({
    APP_URL: "https://sign.example.test",
    // Only the eID Easy stand-in: a CSC provider set in the shell would
    // otherwise be the one these tests use, or find when none is set.
    CSC_API_URL: undefined,
    CSC_CLIENT_ID: undefined,
    CSC_CLIENT_SECRET: undefined,
    EIDEASY_API_URL: standIns.eidEasyUrl,
    EIDEASY_CLIENT_ID: STAND_IN_CLIENT.id,
    EIDEASY_SECRET: STAND_IN_CLIENT.secret,
    EMAIL_CAPTURE_DIR: path.join(storageDir, "outbox"),
    EMAIL_DRIVER: "capture",
    SEAL_TIMESTAMP_URL: undefined,
    SIGNING_PROVIDER: undefined,
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: storageDir,
  });
  storageService = createStorageService();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();

  for (const [name, value] of envBefore) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  await standIns.close();
  await pki.close();
  resetValidationCache();
  await rm(storageDir, { force: true, recursive: true });
});

/** A draft with two signers, each with a signature field. */
async function createDraft(
  copyRecipients: { name: string; email: string }[] = [],
) {
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const sourcePdf = await PDFDocument.create();
  const font = await sourcePdf.embedFont(StandardFonts.Helvetica);

  sourcePdf
    .addPage([612, 792])
    .drawText("Supply agreement", { font, x: 72, y: 720 });

  const sourceBytes = await sourcePdf.save();
  const sourceKey = `test/${envelopeId}/source.pdf`;

  createdUsers.push(userId);
  await storageService.putObject({
    body: sourceBytes,
    contentType: "application/pdf",
    key: sourceKey,
  });
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );
  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash
      ) values ($1, $2, 'Supply agreement', 'draft', $3, 'supply.pdf', $4, 1, $5)
    `,
    [
      envelopeId,
      userId,
      sourceKey,
      sourceBytes.length,
      createHash("sha256").update(sourceBytes).digest("hex"),
    ],
  );
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $2, 1, 612, 792)
    `,
    [randomUUID(), envelopeId],
  );

  const saved = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    {
      copyRecipients,
      signers: [
        { email: "riley@example.test", name: "Riley Recipient" },
        { email: "casey@example.test", name: "Casey Second" },
      ],
    },
    database,
  );
  const [riley, casey] = saved.signers.map((signer) => signer.id);
  const fields = await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [
        {
          height: 0.06,
          page: 1,
          required: true,
          signerId: riley,
          type: "signature",
          width: 0.3,
          x: 0.1,
          y: 0.6,
        },
        {
          height: 0.04,
          page: 1,
          required: true,
          signerId: riley,
          type: "text",
          width: 0.3,
          x: 0.1,
          y: 0.7,
        },
        {
          height: 0.06,
          page: 1,
          required: true,
          signerId: casey,
          type: "signature",
          width: 0.3,
          x: 0.5,
          y: 0.6,
        },
      ],
    },
    database,
  );
  const fieldsFor = (signerId: string) =>
    fields.fields
      .filter((field) => field.signerId === signerId)
      .map((field) => ({ id: field.id!, type: field.type }));

  return {
    casey: { fields: fieldsFor(casey!), id: casey!, name: "Casey Second" },
    envelopeId,
    riley: { fields: fieldsFor(riley!), id: riley!, name: "Riley Recipient" },
    userId,
  };
}

function send(
  draft: { envelopeId: string; userId: string },
  signatureLevel: "advanced" | "qualified" | "simple",
) {
  return sendDraftEnvelope(
    draft.userId,
    draft.envelopeId,
    {
      senderEmail: "sam@example.test",
      senderName: "Sam Sender",
      signatureLevel,
    },
    { database },
  );
}

/**
 * A signing link for whoever's turn it is, and their consent. (The real
 * link went out by email.)
 */
async function linkFor(signerId: string) {
  const link = await issueSigningLink({ expiresInSeconds: 3600 });

  await database.query(
    `
      update signers
      set signing_token_hash = $1, signing_token_expires_at = $2
      where id = $3
    `,
    [link.tokenHash, link.exp, signerId],
  );
  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );

  return link.token;
}

function submissionFor(signer: {
  fields: { id: string; type: string }[];
  name: string;
}) {
  return {
    clientTimezoneOffsetMinutes: 0,
    fields: signer.fields.map((field) =>
      field.type === "signature"
        ? {
            fieldId: field.id,
            inputMethod: "typed",
            type: "signature",
            value: signer.name,
          }
        : { fieldId: field.id, type: field.type, value: "Senior buyer" },
    ),
  };
}

const certificates = new Map<string, ReturnType<TestPki["issueSigner"]>>();

/** A qualified certificate in this name, from the test CA. */
function certificateFor(name: string) {
  const issued =
    certificates.get(name) ??
    pki.issueSigner({ commonName: name, qualified: true });

  certificates.set(name, issued);

  return {
    chain: [issued.certificate, pki.caCertificate],
    privateKeyPem: issued.privateKeyPem,
  };
}

/**
 * The signer goes to the provider, signs (with a certificate in their own
 * name, unless `as` names someone else), and comes back.
 */
async function signAtProvider(
  token: string,
  signer: { fields: { id: string; type: string }[]; name: string },
  { as = signer.name, documentId }: { as?: string; documentId?: string } = {},
) {
  standIns.setSigner(certificateFor(as));

  const started = await startProviderSigning(
    token,
    { ...submissionFor(signer), documentId },
    {
      database,
      storageService,
    },
  );
  const query = await followSigner(started.redirectUrl);

  return {
    query,
    finish: () =>
      resumeProviderSigning(query.get("state") ?? "", query, {
        database,
        storageService,
        verifiedMethodsFor: () => [],
      }),
  };
}

async function sessionStates(envelopeId: string) {
  const result = await database.query<{ state: string }>(
    `select state from provider_signing_sessions where envelope_id = $1`,
    [envelopeId],
  );

  // Sessions started in the same second have no order between them.
  return result.rows.map((row) => row.state).sort();
}

async function stored(key: string) {
  return (await storageService.headObject(key)).exists;
}

test("the sender can choose a provider's signature only when the install has one", async () => {
  const draft = await createDraft();

  assert.deepEqual(
    (
      await getReviewEnvelopeDataForUser(
        draft.userId,
        draft.envelopeId,
        database,
      )
    )?.signingProvider,
    { name: "eID Easy" },
  );

  setEnv({ EIDEASY_CLIENT_ID: undefined });

  try {
    assert.equal(
      (
        await getReviewEnvelopeDataForUser(
          draft.userId,
          draft.envelopeId,
          database,
        )
      )?.signingProvider,
      null,
    );
    await assert.rejects(
      send(draft, "qualified"),
      (error: unknown) =>
        error instanceof EnvelopeMutationError &&
        error.statusCode === 400 &&
        /no signing provider/.test(error.message),
    );
  } finally {
    setEnv({ EIDEASY_CLIENT_ID: STAND_IN_CLIENT.id });
  }

  const status = await database.query<{ status: string }>(
    `select status from envelopes where id = $1`,
    [draft.envelopeId],
  );

  assert.equal(status.rows[0]?.status, "draft");
});

test("two signers sign with qualified signatures, each in a revision of their own", async (t) => {
  const draft = await createDraft();

  await send(draft, "qualified");

  const sent = await database.query<{
    signature_level: string;
    signature_provider: string;
  }>(
    `select signature_level, signature_provider from envelopes where id = $1`,
    [draft.envelopeId],
  );

  assert.deepEqual(sent.rows[0], {
    signature_level: "qualified",
    signature_provider: "eideasy",
  });

  // Signing here directly is refused: this envelope is signed at the
  // provider.
  const rileyToken = await linkFor(draft.riley.id);

  await assert.rejects(
    submitSigningForToken(rileyToken, submissionFor(draft.riley), {
      database,
      storageService,
    }),
    SigningMutationError,
  );

  // Riley signs.
  const riley = await signAtProvider(rileyToken, draft.riley);
  const rileyDone = await riley.finish();

  assert.ok("redirectPath" in rileyDone);

  const afterRiley = await database.query<{
    revision_key: string;
    revision_sha256: string;
    status: string;
  }>(
    `select revision_key, revision_sha256, status from envelopes where id = $1`,
    [draft.envelopeId],
  );
  const firstRevisionKey = afterRiley.rows[0]!.revision_key;
  const firstRevision = (await storageService.getObject(firstRevisionKey)).body;

  assert.equal(afterRiley.rows[0]!.status, "sent");
  assert.equal(
    createHash("sha256").update(firstRevision).digest("hex"),
    afterRiley.rows[0]!.revision_sha256,
  );
  assert.equal(findSignatures(firstRevision).length, 1);

  // A second return for the same completed session confirms completion
  // without signing again or adding duplicate audit events.
  const rileyRepeat = await resumeProviderSigning(
    riley.query.get("state") ?? "",
    riley.query,
    {
      database,
      storageService,
      verifiedMethodsFor: () => [],
    },
  );

  assert.deepEqual(rileyRepeat, {
    redirectPath: "/sign/completed/done?title=Supply+agreement",
  });

  const afterRileyRepeat = await database.query<{
    revision_key: string;
    revision_sha256: string;
    status: string;
  }>(
    `select revision_key, revision_sha256, status from envelopes where id = $1`,
    [draft.envelopeId],
  );

  assert.deepEqual(afterRileyRepeat.rows[0], afterRiley.rows[0]);
  assert.deepEqual(
    Buffer.from((await storageService.getObject(firstRevisionKey)).body),
    Buffer.from(firstRevision),
  );

  const signedAfterRileyRepeat = await database.query<{ count: string }>(
    `select count(*)::text as count from audit_events where envelope_id = $1 and event = 'signed'`,
    [draft.envelopeId],
  );

  assert.equal(signedAfterRileyRepeat.rows[0]?.count, "1");

  // Casey signs on top of Riley's revision, and that finishes the envelope.
  const casey = await signAtProvider(
    await linkFor(draft.casey.id),
    draft.casey,
  );

  await casey.finish();

  const finished = await database.query<{
    revision_key: string;
    signed_pdf_key: string;
    status: string;
  }>(
    `select revision_key, signed_pdf_key, status from envelopes where id = $1`,
    [draft.envelopeId],
  );

  assert.equal(finished.rows[0]!.status, "completed");
  assert.deepEqual(await sessionStates(draft.envelopeId), [
    "completed",
    "completed",
  ]);
  // Revisiting either completed return after the envelope is finished still
  // confirms completion and leaves sealed files and audit history untouched.
  for (const repeatQuery of [riley.query, casey.query]) {
    assert.deepEqual(
      await resumeProviderSigning(repeatQuery.get("state") ?? "", repeatQuery, {
        database,
        storageService,
        verifiedMethodsFor: () => [],
      }),
      { redirectPath: "/sign/completed/done?title=Supply+agreement" },
    );
  }
  // Riley's revision is inside Casey's, so it is not kept on its own.
  assert.equal(await stored(firstRevisionKey), false);

  const signedPdf = (
    await storageService.getObject(finished.rows[0]!.signed_pdf_key)
  ).body;

  const pdf = await PDFDocument.load(signedPdf);
  assert.ok(
    pdf.getPageCount() > 1,
    "the final provider PDF includes its audit page",
  );
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const reader = await getDocument({
    data: signedPdf.slice(),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const last = await reader.getPage(reader.numPages);
  const annotations = (await last.getAnnotations()) as { url?: string }[];
  assert.ok(
    annotations.some(
      (a) =>
        a.url &&
        new URL(a.url).searchParams.get("documentId") === draft.envelopeId,
    ),
  );
  await reader.destroy();

  // Riley's revision is the start of the signed PDF, byte for byte.
  assert.deepEqual(
    Buffer.from(signedPdf.subarray(0, firstRevision.length)),
    Buffer.from(firstRevision),
  );

  const signatures = findSignatures(signedPdf).filter(
    (signature) => signature.subFilter === "ETSI.CAdES.detached",
  );

  assert.equal(signatures.length, 2);

  for (const signature of signatures) {
    const [, firstLength, restStart, restLength] = signature.byteRange;
    const digest = createHash("sha256")
      .update(signedPdf.subarray(0, firstLength))
      .update(signedPdf.subarray(restStart, restStart + restLength))
      .digest();
    const checked = checkSignerSignature(signature.contents, digest, {
      level: "qualified",
    });

    assert.equal(checked.qualified, true);
  }

  // The record says how each signer signed.
  const signedEvents = await database.query<{
    metadata: { providerSignature?: Record<string, unknown> };
  }>(
    `select metadata from audit_events where envelope_id = $1 and event = 'signed' order by sequence`,
    [draft.envelopeId],
  );

  assert.equal(signedEvents.rows.length, 2);

  for (const [index, row] of signedEvents.rows.entries()) {
    assert.equal(row.metadata.providerSignature?.level, "qualified");
    assert.equal(row.metadata.providerSignature?.provider, "eID Easy");
    assert.equal(row.metadata.providerSignature?.method, "smart-id-signature");
    assert.match(
      String(row.metadata.providerSignature?.certificateSubject),
      index === 0 ? /Riley Recipient/ : /Casey Second/,
    );
  }

  assert.equal((await verifyAuditChain(draft.envelopeId, database)).ok, true);

  const detail = await getEnvelopeDetailDataForUser(
    draft.userId,
    draft.envelopeId,
    database,
  );

  assert.equal(
    detail?.signatureTypeLabel,
    "Qualified electronic signatures through eID Easy",
  );
  assert.ok(
    detail?.timeline.some(
      (item) =>
        item.description ===
        "Signed by Riley Recipient with a qualified electronic signature through eID Easy",
    ),
    JSON.stringify(detail?.timeline.map((item) => item.description)),
  );

  // Poppler finds both signatures valid, where it is installed.
  try {
    await run("pdfsig", ["-v"]);
  } catch {
    t.diagnostic("pdfsig is not installed; skipped the poppler check");
    return;
  }

  const file = path.join(storageDir, "signed.pdf");

  await writeFile(file, signedPdf);

  const { stdout } = await run("pdfsig", ["-nocert", file]).catch(
    (error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }),
  );

  assert.equal(
    stdout.match(/Signature Validation: Signature is Valid\./g)?.length,
    2,
    stdout,
  );
});

test("a signer who does not finish at the provider can try again", async () => {
  const draft = await createDraft();

  await send(draft, "advanced");

  const token = await linkFor(draft.riley.id);

  let cancelledKey = "";
  standIns.state.signerCancels = true;

  try {
    const cancelled = await signAtProvider(token, draft.riley);
    cancelledKey = String(
      (
        await database.query(
          "select revision_key from provider_signing_sessions where id=$1",
          [cancelled.query.get("state")],
        )
      ).rows[0].revision_key,
    );

    await assert.rejects(
      cancelled.finish(),
      (error: unknown) =>
        error instanceof ProviderSigningError &&
        error.token === token &&
        error.problem !== "expired",
    );
  } finally {
    standIns.state.signerCancels = false;
  }

  const failed = await database.query<{ revision_key: string }>(
    `select revision_key from provider_signing_sessions where envelope_id = $1`,
    [draft.envelopeId],
  );

  assert.deepEqual(await sessionStates(draft.envelopeId), ["failed"]);
  assert.equal(failed.rows[0]!.revision_key, "");
  assert.equal(await stored(cancelledKey), false);

  const signer = await database.query<{ status: string }>(
    `select status from signers where id = $1`,
    [draft.riley.id],
  );

  assert.equal(signer.rows[0]?.status, "notified");

  // A second try works, and a trip started before it can no longer finish.
  const abandoned = await signAtProvider(token, draft.riley);
  const retry = await signAtProvider(token, draft.riley);

  await assert.rejects(
    abandoned.finish(),
    (error: unknown) =>
      error instanceof ProviderSigningError && error.problem === "expired",
  );
  await retry.finish();

  assert.deepEqual(await sessionStates(draft.envelopeId), [
    "completed",
    "failed",
    "failed",
  ]);

  const envelope = await database.query<{ revision_key: string | null }>(
    `select revision_key from envelopes where id = $1`,
    [draft.envelopeId],
  );

  assert.ok(envelope.rows[0]?.revision_key);
});

test("a return while another is saving the signature leaves that one to finish", async () => {
  const draft = await createDraft();

  await send(draft, "advanced");

  const riley = await signAtProvider(
    await linkFor(draft.riley.id),
    draft.riley,
  );
  const sessionId = riley.query.get("state") ?? "";
  const session = await database.query<{ revision_key: string }>(
    `select revision_key from provider_signing_sessions where id = $1`,
    [sessionId],
  );

  // Another return claimed the session first and is saving it.
  await database.query(
    `update provider_signing_sessions set state = 'signing' where id = $1`,
    [sessionId],
  );

  await assert.rejects(
    riley.finish(),
    (error: unknown) =>
      error instanceof ProviderSigningError && error.problem === "expired",
  );
  assert.deepEqual(await sessionStates(draft.envelopeId), ["signing"]);
  assert.equal(await stored(session.rows[0]!.revision_key), true);
});

test("the next signer's turn starts when the signer is back from the provider", async () => {
  const draft = await createDraft();

  await send(draft, "advanced");

  const riley = await signAtProvider(
    await linkFor(draft.riley.id),
    draft.riley,
  );
  const left = await database.query<{ submitted_at: string }>(
    `select submitted_at from provider_signing_sessions where id = $1`,
    [riley.query.get("state") ?? ""],
  );
  const leftAt = Number(left.rows[0]!.submitted_at);

  // The signer takes a while at the provider.
  await new Promise((resolve) => setTimeout(resolve, 1100));

  const backAt = Math.floor(Date.now() / 1000);

  await riley.finish();

  const signers = await database.query<{
    id: string;
    last_notified_at: string | null;
    signed_at: string | null;
    turn_started_at: string | null;
  }>(
    `select id, signed_at, turn_started_at, last_notified_at from signers where envelope_id = $1`,
    [draft.envelopeId],
  );
  const rileyRow = signers.rows.find((row) => row.id === draft.riley.id)!;
  const caseyRow = signers.rows.find((row) => row.id === draft.casey.id)!;

  // Riley signed when the signed revision says, before leaving.
  assert.equal(Number(rileyRow.signed_at), leftAt);
  assert.ok(leftAt < backAt);
  // Casey's turn, and the invitation, start once Riley is back.
  assert.ok(Number(caseyRow.turn_started_at) >= backAt);
  assert.ok(Number(caseyRow.last_notified_at) >= backAt);
});

test("an ended session keeps no secrets, and the daily cleanup ends abandoned ones", async () => {
  const draft = await createDraft();

  await send(draft, "advanced");

  const token = await linkFor(draft.riley.id);
  // Riley goes to the provider and does not come back.
  const abandoned = await signAtProvider(token, draft.riley);
  const abandonedId = abandoned.query.get("state") ?? "";
  const session = async () =>
    (
      await database.query<{
        expires_at: string;
        revision_key: string;
        secret_data: string;
        state: string;
      }>(
        `select expires_at, revision_key, secret_data, state from provider_signing_sessions where id = $1`,
        [abandonedId],
      )
    ).rows[0]!;
  const before = await session();
  const expiresAt = Number(before.expires_at);

  // Until it expires, the cleanup leaves it alone.
  await runRetentionSweep({ database, now: expiresAt - 1, storageService });
  assert.equal((await session()).state, "pending");
  assert.equal(await stored(before.revision_key), true);

  const summary = await runRetentionSweep({
    database,
    now: expiresAt,
    storageService,
  });
  const after = await session();

  assert.ok(summary.providerSigningSessionsEnded >= 1);
  assert.equal(after.state, "failed");
  assert.equal(after.secret_data, "");
  assert.equal(await stored(before.revision_key), false);

  // A session that finishes keeps none either.
  const retry = await signAtProvider(token, draft.riley);

  await retry.finish();

  const rows = await database.query<{ secret_data: string; state: string }>(
    `select secret_data, state from provider_signing_sessions where envelope_id = $1`,
    [draft.envelopeId],
  );

  assert.deepEqual(
    rows.rows.map((row) => row.secret_data),
    ["", ""],
  );
});

test("two submissions by the last signer at once finish the envelope once, and keep its files", async () => {
  const draft = await createDraft();

  await send(draft, "simple");
  await submitSigningForToken(
    await linkFor(draft.riley.id),
    submissionFor(draft.riley),
    { database, storageService },
  );

  // Casey presses Finish twice.
  const caseyToken = await linkFor(draft.casey.id);
  const results = await Promise.allSettled(
    [1, 2].map(() =>
      submitSigningForToken(caseyToken, submissionFor(draft.casey), {
        database,
        storageService,
      }),
    ),
  );

  assert.deepEqual(results.map((result) => result.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.ok(
    results.some(
      (result) =>
        result.status === "rejected" &&
        result.reason instanceof SigningMutationError,
    ),
  );

  const finished = (
    await database.query<{
      evidence_key: string;
      signed_pdf_key: string;
      status: string;
    }>(
      `select evidence_key, signed_pdf_key, status from envelopes where id = $1`,
      [draft.envelopeId],
    )
  ).rows[0]!;

  assert.equal(finished.status, "completed");

  // The submission that lost deleted none of the files the other saved.
  for (const key of [
    finished.signed_pdf_key,
    finished.evidence_key,
    getRecipientCertificateKey(finished.evidence_key),
  ]) {
    assert.equal(await stored(key), true, key);
  }
});

test("the last signature needs no second connection while it holds the envelope", async () => {
  // A pool of one connection: anything that needed another one while the
  // envelope is locked would wait for it, and give up after 3 seconds.
  const single = new pg.Pool({
    connectionString: (database as unknown as { options: pg.PoolConfig })
      .options.connectionString,
    connectionTimeoutMillis: 3000,
    max: 1,
  });
  const draft = await createDraft();
  // What the code reads without being handed a pool (the install's name,
  // the seal key) comes from this one too.
  const replaced = replaceDbPoolForTests(single);

  try {
    await send(draft, "simple");
    await submitSigningForToken(
      await linkFor(draft.riley.id),
      submissionFor(draft.riley),
      { database: single, storageService },
    );

    const caseyToken = await linkFor(draft.casey.id);

    // Nothing the seal reads from the database is cached.
    invalidateSettingsCache();
    resetSealIdentityCache();

    await submitSigningForToken(caseyToken, submissionFor(draft.casey), {
      database: single,
      storageService,
    });

    const finished = await database.query<{ status: string }>(
      `select status from envelopes where id = $1`,
      [draft.envelopeId],
    );

    assert.equal(finished.rows[0]!.status, "completed");
  } finally {
    replaceDbPoolForTests(replaced ?? database);
    await single.end();
  }
});

test("a revision the cleanup cannot delete is tried again, and the current one is kept", async () => {
  const draft = await createDraft();

  await send(draft, "advanced");

  const rileyToken = await linkFor(draft.riley.id);
  const abandoned = await signAtProvider(rileyToken, draft.riley);
  const sessionRow = async (id: string) =>
    (
      await database.query<{
        expires_at: string;
        revision_key: string;
        state: string;
      }>(
        `select expires_at, revision_key, state from provider_signing_sessions where id = $1`,
        [id],
      )
    ).rows[0]!;
  const abandonedId = abandoned.query.get("state") ?? "";
  const abandonedBefore = await sessionRow(abandonedId);
  const expiresAt = Number(abandonedBefore.expires_at);
  // Storage refuses to delete the abandoned session's revision, once.
  const failingStorage: StorageService = {
    ...storageService,
    deleteObject: async (key) => {
      if (key === abandonedBefore.revision_key) {
        throw new Error("Storage is unavailable.");
      }

      await storageService.deleteObject(key);
    },
  };

  await runRetentionSweep({
    database,
    now: expiresAt,
    storageService: failingStorage,
  });

  // The failed write leaves its durable deletion ticket after retiring the session pointer.
  assert.equal((await sessionRow(abandonedId)).state, "failed");
  assert.equal((await sessionRow(abandonedId)).revision_key, "");
  assert.equal(
    (
      await database.query(
        "select 1 from pending_file_deletions where storage_key=$1",
        [abandonedBefore.revision_key],
      )
    ).rowCount,
    1,
  );
  assert.equal(await stored(abandonedBefore.revision_key), true);

  await runRetentionSweep({ database, now: expiresAt, storageService });

  assert.equal((await sessionRow(abandonedId)).revision_key, "");
  assert.equal(await stored(abandonedBefore.revision_key), false);

  // Riley and Casey sign. Riley's revision is deleted once Casey's replaces
  // it. A real deletion outage leaves a retry for the sweep.
  const riley = await signAtProvider(rileyToken, draft.riley);

  await riley.finish();

  const rileyRevision = await sessionRow(riley.query.get("state") ?? "");
  const casey = await signAtProvider(
    await linkFor(draft.casey.id),
    draft.casey,
  );

  await resumeProviderSigning(casey.query.get("state") ?? "", casey.query, {
    database,
    verifiedMethodsFor: () => [],
    storageService: {
      ...storageService,
      async deleteObject(key) {
        if (key === rileyRevision.revision_key)
          throw new Error("replacement cleanup unavailable");
        await storageService.deleteObject(key);
      },
    },
  });
  assert.equal(
    (
      await database.query(
        "select 1 from pending_file_deletions where storage_key=$1",
        [rileyRevision.revision_key],
      )
    ).rowCount,
    1,
  );
  const caseyRevision = await sessionRow(casey.query.get("state") ?? "");

  await runRetentionSweep({ database, now: expiresAt, storageService });

  // The replaced revision goes, the envelope's current one stays.
  assert.equal(
    (await sessionRow(riley.query.get("state") ?? "")).revision_key,
    "",
  );
  assert.equal(await stored(rileyRevision.revision_key), false);
  assert.equal(
    (await sessionRow(casey.query.get("state") ?? "")).revision_key,
    caseyRevision.revision_key,
  );
  assert.equal(await stored(caseyRevision.revision_key), true);
});

test("a certificate in someone else's name does not sign for the invited signer", async () => {
  const draft = await createDraft();

  await send(draft, "qualified");

  const token = await linkFor(draft.riley.id);
  // Someone holding Riley's link signs in at the provider as themselves.
  const other = await signAtProvider(token, draft.riley, {
    as: "Morgan Other",
  });

  await assert.rejects(
    other.finish(),
    (error: unknown) =>
      error instanceof ProviderSigningError &&
      error.problem === "name" &&
      error.token === token &&
      /Morgan Other/.test(error.message),
  );
  assert.deepEqual(await sessionStates(draft.envelopeId), ["failed"]);

  const signer = await database.query<{ status: string }>(
    `select status from signers where id = $1`,
    [draft.riley.id],
  );

  assert.equal(signer.rows[0]?.status, "notified");

  // Riley, in their own name, can still sign.
  await (await signAtProvider(token, draft.riley)).finish();
  assert.deepEqual(await sessionStates(draft.envelopeId), [
    "completed",
    "failed",
  ]);
});

test("durable first invitation for a multiline title rolls back with the send transaction", async () => {
  const draft = await createDraft();
  await database.query("UPDATE envelopes SET title=$2 WHERE id=$1", [
    draft.envelopeId,
    "Supply\r\nagreement",
  ]);
  setEnv({
    DURABLE_JOBS_ENABLED: "true",
    BETTER_AUTH_SECRET: "fixture-secret-for-durable-workflow",
    CRON_SECRET: "test-cron",
  });
  try {
    const failingDatabase = afterStatement(
      database,
      (sql) => sql.includes("INSERT INTO recovery_jobs"),
      async () => {
        const visible = await database.query(
          "SELECT status FROM envelopes WHERE id = $1",
          [draft.envelopeId],
        );
        assert.equal(visible.rows[0]?.status, "draft");
        throw new Error("forced enqueue transaction rollback");
      },
    );
    await assert.rejects(
      sendDraftEnvelope(
        draft.userId,
        draft.envelopeId,
        {
          senderEmail: "sam@example.test",
          senderName: "Sam Sender",
        },
        { database: failingDatabase },
      ),
      /forced enqueue transaction rollback/,
    );
    const rows = await database.query(
      "SELECT status, (SELECT count(*) FROM recovery_jobs WHERE envelope_id = envelopes.id) AS jobs FROM envelopes WHERE id = $1",
      [draft.envelopeId],
    );
    assert.deepEqual(rows.rows, [{ status: "draft", jobs: 0 }]);
    await send(draft, "simple");
    const recovered = await database.query(
      "SELECT state FROM recovery_jobs WHERE envelope_id = $1",
      [draft.envelopeId],
    );
    assert.deepEqual(recovered.rows, [{ state: "succeeded" }]);
  } finally {
    setEnv({
      DURABLE_JOBS_ENABLED: undefined,
      BETTER_AUTH_SECRET: undefined,
      CRON_SECRET: undefined,
    });
  }
});

test("durable completion commits recipient download links and stable mail intents with publication", async (t) => {
  const cc = { name: "Copy Recipient", email: "copy@example.test" };
  const draft = await createDraft([cc]);
  await send(draft, "simple");
  await submitSigningForToken(
    await linkFor(draft.riley.id),
    submissionFor(draft.riley),
    { database, storageService },
  );
  const token = await linkFor(draft.casey.id);
  setEnv({
    DURABLE_JOBS_ENABLED: "true",
    BETTER_AUTH_SECRET: "fixture-secret-for-durable-workflow",
    CRON_SECRET: "test-cron",
  });
  try {
    const failed: EmailService = {
      async send() {
        throw new Error("fixture provider offline");
      },
      async sendBatch() {
        throw new Error("unexpected batch");
      },
    };
    const failingDatabase = afterStatement(
      database,
      (sql) => sql.includes("INSERT INTO recovery_jobs"),
      async () => {
        const state = await database.query(
          "SELECT status FROM envelopes WHERE id = $1",
          [draft.envelopeId],
        );
        assert.equal(state.rows[0]?.status, "sent");
        throw new Error("forced enqueue transaction rollback");
      },
    );
    await assert.rejects(
      submitSigningForToken(token, submissionFor(draft.casey), {
        database: failingDatabase,
        storageService,
        emailService: failed,
      }),
      /forced enqueue transaction rollback/,
    );
    const rolledBack = await database.query(
      "SELECT id FROM recovery_jobs WHERE envelope_id = $1",
      [draft.envelopeId],
    );
    assert.equal(rolledBack.rowCount, 0);

    await submitSigningForToken(token, submissionFor(draft.casey), {
      database,
      storageService,
      emailService: failed,
    });
    const accepted = await database.query(
      `SELECT e.status, e.signed_pdf_key, s.status AS signer, s.signing_token_hash,
       (SELECT count(*) FROM audit_events WHERE envelope_id=e.id AND event='signed') AS signatures,
       (SELECT count(*) FROM audit_events WHERE envelope_id=e.id AND event='completed') AS completions
       FROM envelopes e JOIN signers s ON s.envelope_id=e.id WHERE s.id=$1`,
      [draft.casey.id],
    );
    assert.deepEqual(accepted.rows, [
      {
        status: "sent",
        signed_pdf_key: null,
        signer: "signed",
        signing_token_hash: null,
        signatures: 2,
        completions: 0,
      },
    ]);
    await assert.rejects(
      submitSigningForToken(token, submissionFor(draft.casey), {
        database,
        storageService,
      }),
    );
    const finalizer = (
      await database.query(
        "SELECT id FROM recovery_jobs WHERE envelope_id=$1 AND kind='finalize_envelope'",
        [draft.envelopeId],
      )
    ).rows;
    assert.equal(finalizer.length, 1);
    // A rendering retry may outlive the signing deadline.
    await database.query("UPDATE envelopes SET expires_at=1 WHERE id=$1", [
      draft.envelopeId,
    ]);
    const pending = await getEnvelopeDetailDataForUser(
      draft.userId,
      draft.envelopeId,
      database,
    );
    assert.equal(pending?.finalizationPending, true);
    assert.equal(pending.deadline, null);
    await assert.rejects(
      changeEnvelopeDeadline(
        draft.userId,
        draft.envelopeId,
        { expiresInDays: 7, senderEmail: "owner@example.test" },
        { database },
      ),
    );
    await assert.rejects(
      changeEnvelopeReminders(draft.userId, draft.envelopeId, 1, { database }),
    );
    await assert.rejects(
      voidSentEnvelope(
        draft.userId,
        draft.envelopeId,
        { senderEmail: "owner@example.test", senderName: "Owner" },
        { database },
      ),
    );
    await assert.rejects(
      getSenderEnvelopeDownload(draft.userId, draft.envelopeId, "signed", {
        database,
      }),
      /preparing final documents/i,
    );
    await runEnvelopeSchedule({ database, emailService: failed });
    assert.equal(
      (
        await database.query(
          "SELECT id FROM recovery_jobs WHERE envelope_id=$1 AND dedupe_key LIKE 'expiry-notice/%'",
          [draft.envelopeId],
        )
      ).rowCount,
      0,
    );
    const staleNotice = await enqueueEmail(
      {
        dedupeKey: "stale-expiry/" + draft.envelopeId,
        envelopeId: draft.envelopeId,
        message: {
          to: "owner@example.test",
          subject: "Expired",
          textBody: "Expired",
          template: "expiry_notice",
        },
        acknowledgement: { kind: "expiry_notice", expiresAt: 1 },
      },
      { database },
    );
    await runRecoveryJobs({
      database,
      jobId: staleNotice.id,
      emailService: failed,
    });
    assert.equal(
      (
        await database.query("SELECT state FROM recovery_jobs WHERE id=$1", [
          staleNotice.id,
        ])
      ).rows[0].state,
      "cancelled",
    );
    await database.query(
      "INSERT INTO account_closure_requests(user_id,requested_at,export_expires_at,purge_after_at,updated_at) VALUES($1,1,1,1,1)",
      [draft.userId],
    );
    const originalError = console.error;
    const deferred = t.mock.method(console, "error", (...args: unknown[]) => {
      if (!(args[1] instanceof AccountPurgeDeferredError))
        originalError(...args);
    });
    const sweep = await runRetentionSweep({
      database,
      storageService,
      emailService: failed,
    });
    deferred.mock.restore();
    assert.ok(
      deferred.mock.calls.some(
        (call) => call.arguments[1] instanceof AccountPurgeDeferredError,
      ),
    );
    assert.ok(sweep.accountPurgeFailures.includes(draft.userId));
    await runRecoveryJobs({ database, jobId: finalizer[0].id });
    const jobs = await database.query<{
      dedupe_key: string;
      state: string;
      user_id: string;
    }>(
      "SELECT dedupe_key, state, user_id FROM recovery_jobs WHERE envelope_id = $1 AND dedupe_key LIKE 'completion/%' ORDER BY dedupe_key",
      [draft.envelopeId],
    );
    const copy = (
      await database.query(
        `SELECT id FROM signers WHERE envelope_id = $1 AND role = 'cc'`,
        [draft.envelopeId],
      )
    ).rows[0]?.id;
    assert.ok(copy);
    const prefix = `completion/${draft.envelopeId}`;
    assert.deepEqual(
      jobs.rows.map((job) => job.dedupe_key),
      [
        `${prefix}/copy/${copy}`,
        `${prefix}/sender`,
        ...[draft.casey.id, draft.riley.id]
          .sort()
          .map((id) => `${prefix}/signer/${id}`),
      ],
    );
    assert.ok(
      jobs.rows.every(
        (job) => job.state === "pending" && job.user_id === draft.userId,
      ),
    );
    const state = await database.query(
      `SELECT status,
        (SELECT count(*) FROM recipient_download_tokens WHERE envelope_id = e.id) AS downloads,
        (SELECT count(*) FROM audit_events WHERE envelope_id = e.id AND event = 'email_sent'
         AND metadata->>'template' = 'completion_notification') AS mail_audits
      FROM envelopes e WHERE e.id = $1`,
      [draft.envelopeId],
    );
    assert.deepEqual(state.rows, [
      { status: "completed", downloads: 6, mail_audits: 0 },
    ]);
  } finally {
    setEnv({
      DURABLE_JOBS_ENABLED: undefined,
      BETTER_AUTH_SECRET: undefined,
      CRON_SECRET: undefined,
    });
  }
});

test("voiding cancels the queued current invitation while the void notice gets an audit", async () => {
  const draft = await createDraft();
  await send(draft, "simple");
  const token = await linkFor(draft.riley.id);
  setEnv({
    DURABLE_JOBS_ENABLED: "true",
    BETTER_AUTH_SECRET: "fixture-secret-for-durable-workflow",
    CRON_SECRET: "test-cron",
  });
  try {
    const current = await database.query<{ signing_token_hash: string }>(
      "SELECT signing_token_hash FROM signers WHERE id = $1",
      [draft.riley.id],
    );
    const id = (
      await enqueueEmail(
        {
          message: {
            subject: "Pending invitation",
            template: "signing_invitation",
            textBody: token,
            to: "riley@example.test",
          },
          dedupeKey: `void-test-invitation/${draft.envelopeId}`,
          envelopeId: draft.envelopeId,
          guard: {
            kind: "signer_token",
            signerId: draft.riley.id,
            tokenHash: current.rows[0]!.signing_token_hash,
          },
        },
        { database },
      )
    ).id;
    await voidSentEnvelope(
      draft.userId,
      draft.envelopeId,
      { senderEmail: "sam@example.test", senderName: "Sam Sender" },
      { database },
    );
    const providerCalls: string[] = [];
    await runRecoveryJobs({
      database,
      jobId: id,
      emailService: {
        async send(message) {
          providerCalls.push(message.template);
          return { accepted: [message.to], rejected: [], messageId: "fixture" };
        },
        async sendBatch() {
          throw new Error("unexpected batch");
        },
      },
    });
    assert.deepEqual(providerCalls, []);
    const jobs = await database.query(
      "SELECT state, payload_ciphertext FROM recovery_jobs WHERE envelope_id = $1 ORDER BY created_at",
      [draft.envelopeId],
    );
    assert.deepEqual(jobs.rows, [
      { state: "cancelled", payload_ciphertext: null },
      { state: "succeeded", payload_ciphertext: null },
    ]);
    const audits = await database.query(
      "SELECT count(*) FROM audit_events WHERE envelope_id = $1 AND event = 'email_sent' AND metadata->>'template' = 'void_notification'",
      [draft.envelopeId],
    );
    assert.equal(audits.rows[0]?.count, 1);
  } finally {
    setEnv({
      DURABLE_JOBS_ENABLED: undefined,
      BETTER_AUTH_SECRET: undefined,
      CRON_SECRET: undefined,
    });
  }
});

test("durable decline stays accepted during an outage and audits only delivery", async () => {
  const draft = await createDraft();
  await send(draft, "simple");
  const token = await linkFor(draft.riley.id);
  setEnv({
    DURABLE_JOBS_ENABLED: "true",
    BETTER_AUTH_SECRET: "fixture-secret-for-durable-workflow",
    CRON_SECRET: "test-cron",
  });
  try {
    const failed: EmailService = {
      async send() {
        throw new Error("fixture provider offline");
      },
      async sendBatch() {
        throw new Error("unexpected batch");
      },
    };
    await declineSigningForToken(
      token,
      { reason: "Cannot agree" },
      { database, emailService: failed },
    );
    const status = await database.query(
      "SELECT status FROM envelopes WHERE id = $1",
      [draft.envelopeId],
    );
    assert.equal(status.rows[0]?.status, "declined");
    const queued = await database.query<{ id: string; state: string }>(
      "SELECT id, state FROM recovery_jobs WHERE envelope_id = $1",
      [draft.envelopeId],
    );
    const job = queued.rows[0];
    assert.equal(job?.state, "pending");
    const audits = () =>
      database.query(
        "SELECT 1 FROM audit_events WHERE envelope_id = $1 AND event = 'email_sent' AND metadata->>'template' = 'decline_notification'",
        [draft.envelopeId],
      );
    assert.equal((await audits()).rowCount, 0);
    await database.query(
      "UPDATE recovery_jobs SET available_at = clock_timestamp() WHERE id = $1",
      [job.id],
    );
    await runRecoveryJobs({ database, jobId: job.id });
    assert.equal((await audits()).rowCount, 1);
  } finally {
    setEnv({
      DURABLE_JOBS_ENABLED: undefined,
      BETTER_AUTH_SECRET: undefined,
      CRON_SECRET: undefined,
    });
  }
});

for (const changed of [false, true]) {
  test(`recover an accepted qualified signature with ${changed ? "a changed" : "its verified"} revision`, async (t) => {
    const draft = await createDraft();
    setEnv({
      DURABLE_JOBS_ENABLED: "true",
      BETTER_AUTH_SECRET: "fixture-secret-for-durable-workflow",
      CRON_SECRET: "test-cron",
    });
    try {
      await send(draft, "qualified");
      await (
        await signAtProvider(await linkFor(draft.riley.id), draft.riley)
      ).finish();
      const finalSession = await signAtProvider(
        await linkFor(draft.casey.id),
        draft.casey,
      );
      if (changed) {
        await finalSession.finish();
      } else {
        // Lose the actual COMMIT reply. The callback's error handler may
        // retire a signing session, but must preserve a committed revision.
        let enqueued = false;
        const lostAck = afterStatement(
          database,
          (sql) => {
            if (sql.includes("INSERT INTO recovery_jobs")) enqueued = true;
            return enqueued && sql === "COMMIT";
          },
          async () => {
            enqueued = false;
            throw new Error("lost provider acceptance acknowledgement");
          },
        );
        await assert.rejects(
          resumeProviderSigning(
            finalSession.query.get("state")!,
            finalSession.query,
            {
              database: lostAck,
              storageService,
              verifiedMethodsFor: () => [],
            },
          ),
          /lost provider acceptance acknowledgement/,
        );
      }
      const snapshot = await database.query(
        `SELECT e.status,e.finalization_pending,e.revision_key,j.id,s.state,s.secret_data
        FROM envelopes e JOIN recovery_jobs j ON j.envelope_id=e.id AND j.kind='finalize_envelope'
        JOIN provider_signing_sessions s ON s.id=$2 WHERE e.id=$1`,
        [draft.envelopeId, finalSession.query.get("state")],
      );
      assert.equal(snapshot.rowCount, 1);
      const row = snapshot.rows[0];
      assert.equal(row.status, "sent");
      assert.equal(row.finalization_pending, true);
      assert.equal(row.state, "completed");
      assert.equal(row.secret_data, "");
      assert.deepEqual(await finalSession.finish(), {
        redirectPath: "/sign/completed/done?title=Supply+agreement",
      });
      if (changed)
        await storageService.putObject({
          key: row.revision_key,
          contentType: "application/pdf",
          body: Uint8Array.of(1),
        });
      const expectedWarning = (value: unknown) =>
        String(value).startsWith(
          "[seal] Long-term validation is incomplete:",
        ) &&
        String(value).includes(
          "Refused to fetch from a private address (127.0.0.1)",
        );
      const originalWarn = console.warn;
      const validation = t.mock.method(
        console,
        "warn",
        (...args: unknown[]) => {
          if (!expectedWarning(args[0])) originalWarn(...args);
        },
      );
      const run = await runRecoveryJobs({ database, jobId: row.id });
      validation.mock.restore();
      assert.equal(
        validation.mock.calls.some((call) =>
          expectedWarning(call.arguments[0]),
        ),
        !changed,
      );
      assert.equal(run.failed, Number(changed));
      const terminal = (
        await database.query(
          "SELECT j.state,j.last_error_code,e.signed_pdf_key FROM recovery_jobs j JOIN envelopes e ON e.id=j.envelope_id WHERE j.id=$1",
          [row.id],
        )
      ).rows[0];
      if (changed) {
        assert.deepEqual(terminal, {
          state: "needs_attention",
          last_error_code: "finalization_artifact_mismatch",
          signed_pdf_key: null,
        });
        await database.query(
          "DELETE FROM pending_file_deletions WHERE envelope_id=$1",
          [draft.envelopeId],
        );
      } else {
        assert.equal(terminal.state, "succeeded");
        const pdf = (await storageService.getObject(terminal.signed_pdf_key))
          .body;
        const signatures = findSignatures(pdf).filter(
          (signature) => signature.subFilter === "ETSI.CAdES.detached",
        );
        assert.equal(signatures.length, 2);
        for (const signature of signatures) {
          const [, first, rest, length] = signature.byteRange;
          const digest = createHash("sha256")
            .update(pdf.subarray(0, first))
            .update(pdf.subarray(rest, rest + length))
            .digest();
          assert.equal(
            checkSignerSignature(signature.contents, digest, {
              level: "qualified",
            }).qualified,
            true,
          );
        }
      }
    } finally {
      setEnv({
        DURABLE_JOBS_ENABLED: undefined,
        BETTER_AUTH_SECRET: undefined,
        CRON_SECRET: undefined,
      });
    }
  });
}
test("revisiting a completed provider return reflects a voided envelope and rejects unknown states", async () => {
  const draft = await createDraft();

  await send(draft, "qualified");

  const riley = await signAtProvider(
    await linkFor(draft.riley.id),
    draft.riley,
  );

  await riley.finish();
  await voidSentEnvelope(
    draft.userId,
    draft.envelopeId,
    { senderEmail: "sam@example.test", senderName: "Sam Sender" },
    { database },
  );

  const repeatAfterVoid = await resumeProviderSigning(
    riley.query.get("state") ?? "",
    riley.query,
    {
      database,
      storageService,
      verifiedMethodsFor: () => [],
    },
  );

  assert.deepEqual(repeatAfterVoid, {
    redirectPath: "/sign/completed/done?status=voided",
  });

  await assert.rejects(
    resumeProviderSigning(
      "unknown-session",
      new URLSearchParams("state=unknown-session"),
      {
        database,
        storageService,
        verifiedMethodsFor: () => [],
      },
    ),
    (error: unknown) =>
      error instanceof ProviderSigningError &&
      error.problem === "expired" &&
      error.token === null,
  );
});

async function addRider(d: Awaited<ReturnType<typeof createDraft>>) {
  const other = randomUUID();
  const rider = await PDFDocument.create();
  rider.addPage([792, 612]).drawText("Delivery schedule");
  const riderBytes = await rider.save();
  const riderKey = `test/${d.envelopeId}/schedule.pdf`;
  await storageService.putObject({
    key: riderKey,
    body: riderBytes,
    contentType: "application/pdf",
  });
  await database.query(
    `insert into envelope_documents(id,envelope_id,display_order,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,source_pdf_hash)
     values($1,$2,2,$3,'rider.pdf',$4,1,$5)`,
    [
      other,
      d.envelopeId,
      riderKey,
      riderBytes.length,
      createHash("sha256").update(riderBytes).digest("hex"),
    ],
  );
  await database.query(
    "insert into envelope_pages(id,envelope_id,document_id,page_number,width_pt,height_pt) values ($1,$2,$3,1,792,612)",
    [randomUUID(), d.envelopeId, other],
  );
  await database.query(
    "update fields set document_id=$1 where signer_id=$2 and type='text'",
    [other, d.riley.id],
  );
  return other;
}

test("a provider signer completes each assigned document before advancing the envelope step", async () => {
  const d = await createDraft();
  await send(d, "qualified");
  const other = await addRider(d);
  const token = await linkFor(d.riley.id);
  const forDoc = (type: string) => ({
    ...d.riley,
    fields: d.riley.fields.filter((f) => f.type === type),
  });
  const first = await signAtProvider(token, forDoc("signature"), {
    documentId: d.envelopeId,
  });
  assert.equal(
    ((await first.finish()) as { redirectPath: string }).redirectPath,
    "/sign/" + token,
  );
  assert.deepEqual(
    (
      await database.query(
        "select status from signers where envelope_id=$1 order by sign_order",
        [d.envelopeId],
      )
    ).rows,
    [{ status: "notified" }, { status: "pending" }],
  );
  assert.deepEqual(await first.finish(), {
    redirectPath: "/sign/completed/done?status=document-signed",
  });
  await assert.rejects(
    correctSentEnvelopeSigner(
      d.userId,
      d.envelopeId,
      d.riley.id,
      { name: "Replacement" },
      { senderName: "Sam Sender", senderEmail: "sam@example.test" },
      { database },
    ),
    /already signed/i,
  );
  await runRetentionSweep({ database, storageService });
  const packetPayload = await getSigningPayloadForToken(token, { database });
  assert.equal(packetPayload.providerSignature?.documentId, other);
  assert.equal(packetPayload.currentSignerFields.length, 1);
  assert.equal(packetPayload.visibleFields.length, 1);
  await assert.rejects(
    startProviderSigning(
      token,
      { ...submissionFor(forDoc("signature")), documentId: d.envelopeId },
      { database, storageService },
    ),
    /already/i,
  );
  await (
    await signAtProvider(token, forDoc("text"), { documentId: other })
  ).finish();
  const docs = await database.query(
    "select provider_revision_key as key,provider_revision_sha256 as sha from envelope_documents where envelope_id=$1 order by display_order",
    [d.envelopeId],
  );
  for (const [index, row] of docs.rows.entries()) {
    const bytes = (await storageService.getObject(row.key)).body;
    assert.equal(
      (await PDFDocument.load(bytes)).getPage(0).getWidth(),
      index === 0 ? 612 : 792,
    );
    assert.equal(createHash("sha256").update(bytes).digest("hex"), row.sha);
    assert.equal(findSignatures(bytes).length, 1);
  }
  assert.deepEqual(
    (
      await database.query(
        "select status from signers where envelope_id=$1 order by sign_order",
        [d.envelopeId],
      )
    ).rows,
    [{ status: "signed" }, { status: "notified" }],
  );
});

test("legacy single-document provider sessions still complete", async () => {
  const draft = await createDraft();
  await send(draft, "qualified");
  const token = await linkFor(draft.riley.id);
  const trip = await signAtProvider(token, draft.riley);
  // An old pod omitted document_id. The rollout trigger attaches its session
  // to the only document before a new pod handles the callback.
  await database.query(
    "update provider_signing_sessions set document_id=null where id=$1",
    [trip.query.get("state")],
  );
  await trip.finish();
  const result = await database.query(
    "select s.status,d.provider_revision_key=e.revision_key as mirrored from signers s join envelopes e on s.envelope_id=e.id join envelope_documents d on d.envelope_id=e.id where s.id=$1",
    [draft.riley.id],
  );
  assert.deepEqual(result.rows, [{ status: "signed", mirrored: true }]);
});

for (const reviewer of [true, false]) {
  test(`each provider-signed document is finalized with that document's provider revision when the last participant is a ${reviewer ? "reviewer" : "partial signer"}`, async () => {
    const d = await createDraft();
    setEnv({
      DURABLE_JOBS_ENABLED: "true",
      BETTER_AUTH_SECRET: "fixture-secret-for-durable-workflow",
      CRON_SECRET: "test-cron",
    });
    try {
      await send(d, "qualified");
      const other = await addRider(d);
      if (reviewer)
        await database.query("DELETE FROM fields WHERE signer_id=$1", [
          d.casey.id,
        ]);
      const token = await linkFor(d.riley.id);
      for (const [type, documentId] of [
        ["signature", d.envelopeId],
        ["text", other],
      ]) {
        await (
          await signAtProvider(
            token,
            {
              ...d.riley,
              fields: d.riley.fields.filter((f) => f.type === type),
            },
            { documentId },
          )
        ).finish();
      }
      const last = await linkFor(d.casey.id);
      if (reviewer)
        await completeReadOnlyReviewForToken(
          last,
          { acknowledged: true, clientTimezoneOffsetMinutes: 0 },
          { database },
        );
      else
        await (
          await signAtProvider(last, d.casey, { documentId: d.envelopeId })
        ).finish();
      const job = (
        await database.query(
          "SELECT id FROM recovery_jobs WHERE envelope_id=$1 AND kind='finalize_envelope'",
          [d.envelopeId],
        )
      ).rows[0];
      assert.equal(
        (await runRecoveryJobs({ database, jobId: job.id })).failed,
        0,
      );
      const docs = (
        await database.query(
          "SELECT * FROM envelope_documents WHERE envelope_id=$1 ORDER BY display_order",
          [d.envelopeId],
        )
      ).rows;
      for (const [i, doc] of docs.entries()) {
        const source = (
          await storageService.getObject(doc.provider_revision_key)
        ).body;
        const pdf = (await storageService.getObject(doc.signed_pdf_key)).body;
        assert.deepEqual(
          Buffer.from(pdf.subarray(0, source.length)),
          Buffer.from(source),
        );
        assert.equal((await PDFDocument.load(pdf)).getPageCount() >= 2, true);
        const signatures = findSignatures(pdf).filter(
          (sig) => sig.subFilter === "ETSI.CAdES.detached",
        );
        assert.equal(signatures.length, i === 0 && !reviewer ? 2 : 1);
        for (const sig of signatures) {
          const [, a, b, n] = sig.byteRange;
          const digest = createHash("sha256")
            .update(pdf.subarray(0, a))
            .update(pdf.subarray(b, b + n))
            .digest();
          assert.equal(
            checkSignerSignature(sig.contents, digest, { level: "qualified" })
              .qualified,
            true,
          );
        }
      }
    } finally {
      setEnv({
        DURABLE_JOBS_ENABLED: undefined,
        BETTER_AUTH_SECRET: undefined,
        CRON_SECRET: undefined,
      });
    }
  });
}

test("provider startup records its revision before a PUT with a lost acknowledgement", async () => {
  const draft = await createDraft();
  await send(draft, "advanced");
  const token = await linkFor(draft.riley.id);
  standIns.setSigner(certificateFor(draft.riley.name));
  let revision = "";
  let registered = false;
  await assert.rejects(
    startProviderSigning(token, submissionFor(draft.riley), {
      database,
      storageService: {
        ...storageService,
        async putObject(input) {
          revision = input.key;
          registered = !!(
            await database.query(
              "select 1 from draft_storage_cleanup where $1=any(storage_keys)",
              [revision],
            )
          ).rowCount;
          await storageService.putObject(input);
          throw new Error("lost provider PUT acknowledgement");
        },
        async deleteObject() {
          throw new Error("cleanup offline");
        },
      },
    }),
    /lost provider PUT/,
  );
  assert.ok(revision);
  assert.equal(registered, true);
  assert.equal(
    (
      await database.query(
        "select 1 from pending_file_deletions where storage_key=$1",
        [revision],
      )
    ).rowCount,
    1,
  );
  await runRetentionSweep({ database, storageService });
  assert.equal(await stored(revision), false);
});

test("replacing a provider session preserves its prepared revision if a template owns it", async () => {
  const draft = await createDraft();
  await send(draft, "advanced");
  const token = await linkFor(draft.riley.id);
  const first = await signAtProvider(token, draft.riley);
  const { rows } = await database.query(
    "select revision_key from provider_signing_sessions where id=$1",
    [first.query.get("state")],
  );
  const key = String(rows[0].revision_key);
  await database.query(
    `insert into templates(id,user_id,name,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,roles,fields)
    values($1,$2,'Shared',$3,'shared.pdf',1,1,'[{"id":"r","name":"Signer"}]','[]')`,
    [randomUUID(), draft.userId, key],
  );
  await signAtProvider(token, draft.riley);
  assert.equal(await stored(key), true);
});

test("envelope purge drains a paused provider startup PUT before retiring its revision", async () => {
  const draft = await createDraft();
  await send(draft, "advanced");
  const token = await linkFor(draft.riley.id);
  standIns.setSigner(certificateFor(draft.riley.name));
  const inPut = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  const start = startProviderSigning(token, submissionFor(draft.riley), {
    database,
    storageService: {
      ...storageService,
      async putObject(input) {
        inPut.resolve(input.key);
        await resume.promise;
        return storageService.putObject(input);
      },
    },
  });
  const key = await inPut.promise;
  let purge: Promise<number> | undefined;
  try {
    await assert.rejects(
      database.query("select id from envelopes where id=$1 for update nowait", [
        draft.envelopeId,
      ]),
      { code: "55P03" },
    );
    purge = deleteEnvelopesAndFiles(
      [draft.envelopeId],
      database,
      storageService,
    );
  } finally {
    resume.resolve();
    await start;
  }
  assert.equal(await purge, 1);
  assert.equal(await stored(key), false);
});

test("a successful callback preserves the template's prepared bytes and finalizes from a fresh signed revision", async () => {
  const draft = await createDraft();
  await send(draft, "qualified");
  await (
    await signAtProvider(await linkFor(draft.riley.id), draft.riley)
  ).finish();
  const trip = await signAtProvider(await linkFor(draft.casey.id), draft.casey);
  const sessionId = trip.query.get("state")!;
  const preparedKey = (
    await database.query(
      "select revision_key from provider_signing_sessions where id=$1",
      [sessionId],
    )
  ).rows[0].revision_key;
  const prepared = Buffer.from(
    (await storageService.getObject(preparedKey)).body,
  );
  const hash = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");
  const templateId = randomUUID();
  await database.query(
    `insert into templates(id,user_id,name,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,roles,fields)
    values($1,$2,'Prepared original',$3,'shared.pdf',$4,1,'[{"id":"r","name":"Signer"}]','[]')`,
    [templateId, draft.userId, preparedKey, prepared.length],
  );

  let registered = false;
  await resumeProviderSigning(sessionId, trip.query, {
    database,
    verifiedMethodsFor: () => [],
    storageService: {
      ...storageService,
      async putObject(input) {
        if (input.key.includes("/revisions/")) {
          registered = !!(
            await database.query(
              "select 1 from draft_storage_cleanup where $1=any(storage_keys)",
              [input.key],
            )
          ).rowCount;
        }
        return storageService.putObject(input);
      },
    },
  });
  const row = (
    await database.query(
      `select t.source_pdf_key, s.revision_key, d.provider_revision_key, d.provider_revision_sha256, d.signed_pdf_key,
      e.revision_key as legacy_revision_key from provider_signing_sessions s join envelope_documents d on d.id=s.document_id
      join envelopes e on e.id=d.envelope_id cross join templates t where s.id=$1 and t.id=$2`,
      [sessionId, templateId],
    )
  ).rows[0];
  const original = Buffer.from(
    (await storageService.getObject(row.source_pdf_key)).body,
  );
  assert.equal(hash(original), hash(prepared));
  assert.deepEqual(original, prepared);
  assert.notEqual(row.revision_key, preparedKey);
  assert.equal(row.revision_key, row.provider_revision_key);
  assert.equal(row.legacy_revision_key, row.revision_key);
  const signed = Buffer.from(
    (await storageService.getObject(row.revision_key)).body,
  );
  assert.notEqual(hash(signed), hash(prepared));
  assert.equal(hash(signed), row.provider_revision_sha256);
  const output = Buffer.from(
    (await storageService.getObject(row.signed_pdf_key)).body,
  );
  assert.deepEqual(output.subarray(0, signed.length), signed);
  assert.equal(registered, true);
});

test("an unacknowledged signed revision PUT leaves a durable deletion ticket", async () => {
  const draft = await createDraft();
  await send(draft, "qualified");
  const trip = await signAtProvider(await linkFor(draft.riley.id), draft.riley);
  let signedKey = "";
  await assert.rejects(
    resumeProviderSigning(trip.query.get("state")!, trip.query, {
      database,
      verifiedMethodsFor: () => [],
      storageService: {
        ...storageService,
        async putObject(input) {
          await storageService.putObject(input);
          signedKey = input.key;
          throw new Error("lost signed PUT acknowledgement");
        },
        async deleteObject() {
          throw new Error("storage deletes unavailable");
        },
      },
    }),
    /lost signed PUT acknowledgement/,
  );
  assert.ok(signedKey);
  assert.equal(await stored(signedKey), true);
  assert.equal(
    (
      await database.query(
        "select 1 from pending_file_deletions where storage_key=$1",
        [signedKey],
      )
    ).rowCount,
    1,
  );
  assert.deepEqual(
    (
      await database.query(
        "select provider_revision_key from envelope_documents where envelope_id=$1",
        [draft.envelopeId],
      )
    ).rows,
    [{ provider_revision_key: null }],
  );
  await runRetentionSweep({ database, storageService });
  assert.equal(await stored(signedKey), false);
});
