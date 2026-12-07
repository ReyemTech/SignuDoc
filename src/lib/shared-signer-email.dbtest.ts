import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { ZodError } from "zod";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { createApiKey } from "./api-keys.ts";
import {
  apiCreateEnvelopeSchema,
  createEnvelopeForApi,
  type ApiActor,
} from "./api/envelopes.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import {
  correctSentEnvelopeSigner,
  EnvelopeMutationError,
  getReviewEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
} from "./envelopes.ts";
import { PART11_SHARED_EMAIL_MESSAGE } from "./part11.ts";
import { sendAutomaticEnvelopeReminder } from "./reminders.ts";
import {
  duplicateSignerEmailMessage,
  sharedEmailSameStepMessage,
} from "./schemas/signer.ts";
import { issueSigningLink } from "./services/signing-links.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import { saveSettings } from "./settings.ts";
import {
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
} from "./signing.ts";

// Two signers of one envelope who share an email address, as a couple with
// one inbox does, against a real Postgres. Each is invited, reminded and
// sent codes under their own name, with their own link and fields; the same
// name at the same address is still refused, by the app and the database;
// and Part 11 mode keeps one address for each signer. Run with
// `npm run test:db`.

process.env.APP_URL ??= "https://sign.example.test";

const DAY = 24 * 60 * 60;

// A PNG of one transparent pixel, standing in for a drawn signature.
const DRAWN_SIGNATURE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

let database: pg.Pool;
let workDir: string;
let outboxDir: string;
let storageService: StorageService;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-shared-email-"));
  outboxDir = path.join(workDir, "outbox");
  Object.assign(process.env, {
    EMAIL_CAPTURE_DIR: outboxDir,
    EMAIL_DRIVER: "capture",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: workDir,
  });
  storageService = createStorageService();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(workDir, { force: true, recursive: true });
});

/** A couple's one inbox, new for each test. */
function sharedInbox() {
  return `lee.family-${randomUUID()}@example.test`;
}

type CapturedEmail = {
  subject: string;
  template: string;
  text: string;
  to: string[];
};

async function emailsTo(address: string, template: string) {
  const files = await readdir(outboxDir).catch(() => [] as string[]);
  const emails = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map(
        async (file) =>
          JSON.parse(
            await readFile(path.join(outboxDir, file), "utf8"),
          ) as CapturedEmail,
      ),
  );

  return emails.filter(
    (email) =>
      email.template === template &&
      email.to.some((to) => to.toLowerCase() === address.toLowerCase()),
  );
}

/** Checks that each name has one of these emails, which says it is theirs. */
function assertOneEachFor(
  emails: readonly CapturedEmail[],
  names: readonly string[],
) {
  assert.equal(emails.length, names.length);

  for (const name of names) {
    const email = emails.find((candidate) =>
      candidate.subject.startsWith(`For ${name}: `),
    );

    assert.ok(email, `no email is addressed to ${name}`);
    assert.ok(
      email.text.includes(`This link is for ${name} only.`),
      `the email to ${name} does not say the link is theirs`,
    );
  }
}

/** A new sender, and a one-page PDF stored for a new envelope. */
async function prepareEnvelope() {
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const sourcePdf = await PDFDocument.create();

  sourcePdf.addPage([612, 792]);

  const bytes = await sourcePdf.save();
  const key = `test/${envelopeId}.pdf`;

  await storageService.putObject({
    body: bytes,
    contentType: "application/pdf",
    key,
  });
  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );

  return {
    envelopeId,
    pdf: {
      hash: createHash("sha256").update(bytes).digest("hex"),
      key,
      size: bytes.length,
    },
    userId,
  };
}

async function addPage(envelopeId: string) {
  await database.query(
    `
      insert into envelope_pages (id, envelope_id, page_number, width_pt, height_pt)
      values ($1, $2, 1, 612, 792)
    `,
    [randomUUID(), envelopeId],
  );
}

type Person = { email: string; name: string; signingStep?: number };

/** A draft with these signers, in list order, each with a signature field. */
async function createDraft(people: readonly Person[]) {
  const { envelopeId, pdf, userId } = await prepareEnvelope();

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash
      ) values ($1, $2, 'Contract', 'draft', $3, 'contract.pdf', $4, 1, $5)
    `,
    [envelopeId, userId, pdf.key, pdf.size, pdf.hash],
  );
  await addPage(envelopeId);

  const saved = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    { signers: people },
    database,
  );

  await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: saved.signers.map((signer, index) => ({
        height: 0.05,
        page: 1,
        required: true,
        signerId: signer.id,
        type: "signature",
        width: 0.2,
        x: 0.1,
        y: 0.1 + index * 0.1,
      })),
    },
    database,
  );

  return { envelopeId, saved, userId };
}

type Party = {
  fieldId: string;
  id: string;
  name: string;
  token: string | null;
};

/**
 * An envelope out for signature to these people, in list order, each with
 * a signature field. The first step's signers are waiting with a link each,
 * and those not asked for an emailed code have agreed to electronic
 * records; the rest are pending.
 */
async function createSentEnvelope(
  people: readonly (Person & {
    requireEmailCode?: boolean;
    signingStep: number;
  })[],
) {
  const { envelopeId, pdf, userId } = await prepareEnvelope();
  const now = Math.floor(Date.now() / 1000);

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at, expires_at,
        reminder_interval_days
      ) values ($1, $2, 'Contract', 'sent', $3, 'contract.pdf', $4, 1, $5, $6, $7, 1)
    `,
    [envelopeId, userId, pdf.key, pdf.size, pdf.hash, now, now + 30 * DAY],
  );
  await addPage(envelopeId);

  const parties: Party[] = [];

  for (const [index, person] of people.entries()) {
    const id = randomUUID();
    const fieldId = randomUUID();
    const waiting = person.signingStep === people[0]?.signingStep;
    const link = waiting
      ? await issueSigningLink({ expiresInSeconds: DAY, issuedAt: now })
      : null;

    await database.query(
      `
        insert into signers (
          id, envelope_id, name, email, sign_order, signing_step, status,
          signing_token_hash, signing_token_expires_at, turn_started_at,
          last_notified_at, require_email_code
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11)
      `,
      [
        id,
        envelopeId,
        person.name,
        person.email,
        index + 1,
        person.signingStep,
        waiting ? "notified" : "pending",
        link?.tokenHash ?? null,
        link?.exp ?? null,
        // Waiting two days, so an automatic reminder every day is due.
        waiting ? now - 2 * DAY : null,
        person.requireEmailCode ?? false,
      ],
    );
    await database.query(
      `
        insert into fields (
          id, envelope_id, signer_id, type, page, x, y, width, height
        ) values ($1, $2, $3, 'signature', 1, 0.1, $4, 0.2, 0.05)
      `,
      [fieldId, envelopeId, id, 0.1 + index * 0.06],
    );

    if (link && !person.requireEmailCode) {
      await recordSignerConsent(
        link.token,
        { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
        { database },
      );
    }

    parties.push({
      fieldId,
      id,
      name: person.name,
      token: link?.token ?? null,
    });
  }

  return { envelopeId, parties, userId };
}

/**
 * Gives a signer whose turn has come a link this test knows, the way the
 * invitation's link would be opened, and has them agree to electronic
 * records.
 */
async function takeOverLink(party: Party) {
  const now = Math.floor(Date.now() / 1000);
  const link = await issueSigningLink({ expiresInSeconds: DAY, issuedAt: now });
  const updated = await database.query(
    `
      update signers
      set signing_token_hash = $1, signing_token_expires_at = $2
      where id = $3 and status = 'notified'
    `,
    [link.tokenHash, link.exp, party.id],
  );

  assert.equal(updated.rowCount, 1, `${party.name} is not waiting`);
  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );
  party.token = link.token;
}

function sign(party: Party) {
  assert.ok(party.token, `${party.name} has no link`);

  return submitSigningForToken(
    party.token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        {
          fieldId: party.fieldId,
          imageDataUrl: DRAWN_SIGNATURE,
          inputMethod: "drawn",
          type: "signature",
        },
      ],
    },
    { database },
  );
}

async function envelopeStatusOf(envelopeId: string) {
  const result = await database.query<{ status: string }>(
    `select status from envelopes where id = $1`,
    [envelopeId],
  );

  return result.rows[0]?.status;
}

test("two names at one address are two signers, and one name twice is refused", async () => {
  const inbox = sharedInbox();
  const draft = await createDraft([
    { email: inbox, name: "Sam Lee" },
    { email: inbox, name: "Alex Lee" },
  ]);

  assert.deepEqual(
    draft.saved.signers.map((signer) => [signer.name, signer.signOrder]),
    [
      ["Sam Lee", 1],
      ["Alex Lee", 2],
    ],
  );

  // The same person entered twice, whatever the case or the spaces.
  await assert.rejects(
    replaceDraftEnvelopeSigners(
      draft.userId,
      draft.envelopeId,
      {
        signers: [
          { email: inbox, name: "Sam Lee" },
          { email: inbox.toUpperCase(), name: " sam  LEE " },
        ],
      },
      database,
    ),
    (error: unknown) =>
      error instanceof ZodError &&
      error.issues.some(
        (issue) => issue.message === duplicateSignerEmailMessage,
      ),
  );

  // And by the database, should anything write past the app.
  await assert.rejects(
    database.query(
      `
        insert into signers (id, envelope_id, name, email, sign_order, status)
        values ($1, $2, 'SAM LEE', $3, 3, 'pending')
      `,
      [randomUUID(), draft.envelopeId, inbox.toUpperCase()],
    ),
    (error: unknown) => {
      const { code, constraint } = error as {
        code?: string;
        constraint?: string;
      };

      return (
        code === "23505" && constraint === "idx_signers_envelope_email_name"
      );
    },
  );
});

test("a couple cannot sign at the same time: saving and sending refuse one step", async () => {
  const inbox = sharedInbox();
  const draft = await createDraft([
    { email: inbox, name: "Sam Lee" },
    { email: inbox, name: "Alex Lee" },
  ]);
  const sameStepMessage = sharedEmailSameStepMessage("Sam Lee", "Alex Lee");

  // Saving them in one step is refused.
  await assert.rejects(
    replaceDraftEnvelopeSigners(
      draft.userId,
      draft.envelopeId,
      {
        signers: [
          { email: inbox, name: "Sam Lee", signingStep: 1 },
          { email: inbox, name: "Alex Lee", signingStep: 1 },
        ],
      },
      database,
    ),
    (error: unknown) =>
      error instanceof EnvelopeMutationError &&
      error.message === sameStepMessage,
  );

  // A draft that has them in one step anyway, as one saved before the rule
  // or written by hand, cannot be sent, and the review step says why.
  await database.query(
    `update signers set signing_step = 1 where envelope_id = $1`,
    [draft.envelopeId],
  );

  const review = await getReviewEnvelopeDataForUser(
    draft.userId,
    draft.envelopeId,
    database,
  );

  assert.equal(review?.canSend, false);
  assert.equal(review?.disabledReason, sameStepMessage);
  await assert.rejects(
    sendDraftEnvelope(
      draft.userId,
      draft.envelopeId,
      { senderEmail: "sam@example.test", senderName: "Sam Sender" },
      { database },
    ),
    (error: unknown) =>
      error instanceof EnvelopeMutationError &&
      error.message === sameStepMessage,
  );
  assert.equal(await envelopeStatusOf(draft.envelopeId), "draft");
});

test("sending invites only the first of a couple, under their own name", async () => {
  const inbox = sharedInbox();
  const otherEmail = `pat-${randomUUID()}@example.test`;
  const draft = await createDraft([
    { email: inbox, name: "Sam Lee", signingStep: 1 },
    { email: otherEmail, name: "Pat Witness", signingStep: 1 },
    { email: inbox, name: "Alex Lee", signingStep: 2 },
  ]);

  await sendDraftEnvelope(
    draft.userId,
    draft.envelopeId,
    { senderEmail: "sam@example.test", senderName: "Sam Sender" },
    { database },
  );

  // One email in the shared inbox, for Sam; Alex's comes in turn.
  assertOneEachFor(await emailsTo(inbox, "signing_invitation"), ["Sam Lee"]);

  // Someone with an address of their own gets the invitation as before.
  const [ownInvitation, ...more] = await emailsTo(
    otherEmail,
    "signing_invitation",
  );

  assert.ok(ownInvitation);
  assert.equal(more.length, 0);
  assert.doesNotMatch(ownInvitation.subject, /^For /);
  assert.doesNotMatch(ownInvitation.text, /This link is for/);

  const waiting = await database.query<{ hash: string | null; name: string }>(
    `
      select name, signing_token_hash as hash from signers
      where envelope_id = $1 and status = 'notified'
      order by sign_order
    `,
    [draft.envelopeId],
  );

  assert.deepEqual(
    waiting.rows.map((row) => row.name),
    ["Sam Lee", "Pat Witness"],
  );
  assert.ok(waiting.rows.every((row) => row.hash));
});

test("when one of a couple signs, the other is invited under their own name", async () => {
  const inbox = sharedInbox();
  const envelope = await createSentEnvelope([
    { email: inbox, name: "Sam Lee", signingStep: 1 },
    { email: inbox, name: "Alex Lee", signingStep: 2 },
  ]);
  const [sam, alex] = envelope.parties as [Party, Party];

  await sign(sam);

  assertOneEachFor(await emailsTo(inbox, "signing_invitation"), ["Alex Lee"]);

  await takeOverLink(alex);
  await sign(alex);

  assert.equal(await envelopeStatusOf(envelope.envelopeId), "completed");

  // Each signature is recorded against its own signer, under their name.
  const signed = await database.query<{ name: string; signerId: string }>(
    `
      select
        metadata->>'signerName' as name,
        metadata->>'signerId' as "signerId"
      from audit_events
      where envelope_id = $1 and event = 'signed'
      order by metadata->>'signerName'
    `,
    [envelope.envelopeId],
  );

  assert.deepEqual(
    signed.rows.map((row) => [row.name, row.signerId]),
    [
      ["Alex Lee", alex.id],
      ["Sam Lee", sam.id],
    ],
  );
});

test("emailed codes and reminders to a shared inbox say who each is for", async () => {
  const inbox = sharedInbox();
  const envelope = await createSentEnvelope([
    {
      email: inbox,
      name: "Alex Lee",
      requireEmailCode: true,
      signingStep: 1,
    },
    { email: inbox, name: "Sam Lee", signingStep: 2 },
  ]);
  const alex = envelope.parties[0]!;

  assert.ok(alex.token);
  assert.equal(
    (await sendSignerEmailCode(alex.token, { database })).sent,
    true,
  );

  const codes = await emailsTo(inbox, "signing_code");

  assert.equal(codes.length, 1);
  assert.match(codes[0]!.subject, /^For Alex Lee: /);

  assert.equal(
    await sendAutomaticEnvelopeReminder(envelope.envelopeId, { database }),
    true,
  );
  // Only Alex is waiting; Sam's turn has not come.
  assertOneEachFor(await emailsTo(inbox, "automatic_reminder"), ["Alex Lee"]);
});

test("correcting a signer to the address of another in their step is refused", async () => {
  const inbox = sharedInbox();
  const envelope = await createSentEnvelope([
    { email: inbox, name: "Sam Lee", signingStep: 1 },
    {
      email: `alex-${randomUUID()}@example.test`,
      name: "Alex Lee",
      signingStep: 1,
    },
    {
      email: `kim-${randomUUID()}@example.test`,
      name: "Kim Lee",
      signingStep: 2,
    },
  ]);
  const [, alex, kim] = envelope.parties as [Party, Party, Party];
  const context = {
    ipAddress: "203.0.113.8",
    senderEmail: "sam@example.test",
    senderName: "Sam Sender",
    userAgent: "test",
  };

  // Alex signs at the same time as Sam, so cannot move to Sam's inbox.
  await assert.rejects(
    correctSentEnvelopeSigner(
      envelope.userId,
      envelope.envelopeId,
      alex.id,
      { email: inbox },
      context,
      { database },
    ),
    (error: unknown) =>
      error instanceof EnvelopeMutationError &&
      error.message === sharedEmailSameStepMessage("Sam Lee", "Alex Lee"),
  );

  // Kim signs after Sam, so may share it.
  const corrected = await correctSentEnvelopeSigner(
    envelope.userId,
    envelope.envelopeId,
    kim.id,
    { email: inbox },
    context,
    { database },
  );

  assert.equal(corrected.email, inbox);
});

test("Part 11 mode keeps one address for each signer", async () => {
  const inbox = sharedInbox();
  const draft = await createDraft([
    { email: inbox, name: "Sam Lee" },
    { email: inbox, name: "Alex Lee" },
  ]);

  await saveSettings({ part11Mode: true }, database);

  try {
    const review = await getReviewEnvelopeDataForUser(
      draft.userId,
      draft.envelopeId,
      database,
    );

    assert.equal(review?.canSend, false);
    assert.equal(review?.disabledReason, PART11_SHARED_EMAIL_MESSAGE);

    await assert.rejects(
      sendDraftEnvelope(
        draft.userId,
        draft.envelopeId,
        { senderEmail: "sam@example.test", senderName: "Sam Sender" },
        { database },
      ),
      (error: unknown) =>
        error instanceof EnvelopeMutationError &&
        error.statusCode === 400 &&
        error.message === PART11_SHARED_EMAIL_MESSAGE,
    );
  } finally {
    await saveSettings({ part11Mode: false }, database);
  }

  assert.equal(await envelopeStatusOf(draft.envelopeId), "draft");
  assert.equal(
    (await emailsTo(inbox, "signing_invitation")).length,
    0,
    "no one was invited",
  );
});

async function createApiActor(): Promise<ApiActor> {
  const userId = randomUUID();
  const email = `${userId}@example.test`;

  createdUsers.push(userId);
  await database.query(
    `
      insert into public."user" (id, name, email, role, "emailVerified")
      values ($1, 'Billing App', $2, 'admin', true)
    `,
    [userId, email],
  );

  const { summary } = await createApiKey(
    { email, userId },
    { expiresInDays: null, name: "Billing app", scope: "write" },
    database,
  );

  return {
    apiKeyId: summary.id,
    email,
    ipAddress: "203.0.113.7",
    name: "Billing App",
    scope: "write",
    userAgent: "billing-app/1.0",
    userId,
  };
}

test("through the API, each of two signers at one address gets their own fields", async () => {
  const actor = await createApiActor();
  const inbox = sharedInbox();
  const document = await PDFDocument.create();

  document.addPage([612, 792]);

  const envelope = await createEnvelopeForApi(
    actor,
    apiCreateEnvelopeSchema.parse({
      fields: [
        {
          height: 0.05,
          page: 1,
          signer: "sam",
          type: "signature",
          width: 0.3,
          x: 0.1,
          y: 0.8,
        },
        {
          height: 0.03,
          page: 1,
          signer: "sam",
          type: "date",
          width: 0.2,
          x: 0.1,
          y: 0.9,
        },
        {
          height: 0.05,
          page: 1,
          signer: "alex",
          type: "signature",
          width: 0.3,
          x: 0.5,
          y: 0.8,
        },
      ],
      send: { permittedUseConfirmed: true },
      signers: [
        { email: inbox, name: "Sam Lee", ref: "sam" },
        { email: inbox, name: "Alex Lee", ref: "alex" },
      ],
      title: "Contract",
    }),
    {
      body: await document.save(),
      contentType: "application/pdf",
      filename: "contract.pdf",
    },
    database,
  );

  assert.deepEqual(
    envelope.signers.map((signer) => [signer.ref, signer.name, signer.status]),
    [
      ["sam", "Sam Lee", "notified"],
      ["alex", "Alex Lee", "pending"],
    ],
  );

  const fields = await database.query<{ signerId: string; type: string }>(
    `select signer_id as "signerId", type from fields where envelope_id = $1`,
    [envelope.id],
  );
  const typesFor = (signerId: string | undefined) =>
    fields.rows
      .filter((row) => row.signerId === signerId)
      .map((row) => row.type)
      .sort();

  assert.deepEqual(typesFor(envelope.signers[0]?.id), ["date", "signature"]);
  assert.deepEqual(typesFor(envelope.signers[1]?.id), ["signature"]);
  assertOneEachFor(await emailsTo(inbox, "signing_invitation"), ["Sam Lee"]);
});
