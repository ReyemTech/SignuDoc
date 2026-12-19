import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";
import { ZodError } from "zod";

import { openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import {
  getPrepareEnvelopeDataForUser,
  getReviewEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
} from "./envelopes.ts";
import type { EmailService } from "./services/email.ts";
import { issueSigningLink } from "./services/signing-links.ts";
import type { StorageService } from "./services/storage.ts";
import {
  getSigningPayloadForToken,
  recordSignerConsent,
  SigningMutationError,
  submitSigningForToken,
} from "./signing.ts";

// Checkbox groups against a real Postgres (issue #318): the boxes of a group
// carry a rule for how many of them the signer ticks, sending waits until
// the rule can be met, and signing is refused until it is. Run with
// `npm run test:db`.

process.env.APP_URL ??= "https://sign.example.test";

let database: pg.Pool;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  // The next signer's invitation reads the install's name through the shared pool.
  globalThis.__signudocPgPool = database;
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
});

async function createUser() {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );

  return userId;
}

async function createDraft() {
  const userId = await createUser();
  const envelopeId = randomUUID();

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash
      ) values ($1, $2, 'Survey', 'draft', $3, 'survey.pdf', 10, 1, $4)
    `,
    [envelopeId, userId, `test/${envelopeId}.pdf`, "a".repeat(64)],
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
    { signers: [{ email: "riley@example.test", name: "Riley Recipient" }] },
    database,
  );

  return { envelopeId, riley: saved.signers[0]!.id, userId };
}

function field(
  signerId: string,
  type: string,
  y: number,
  extra: Record<string, unknown> = {},
) {
  return {
    height: 0.03,
    page: 1,
    required: true,
    signerId,
    type,
    width: 0.03,
    x: 0.1,
    y,
    ...extra,
  };
}

test("a checkbox group is saved with its rule, and sending waits until the rule can be met", async () => {
  const { envelopeId, riley, userId } = await createDraft();
  const groupId = randomUUID();
  const box = (y: number, rule: Record<string, unknown>) =>
    field(riley, "checkbox", y, { groupId, ...rule });
  const save = (fields: unknown[]) =>
    replaceDraftEnvelopeFields(userId, envelopeId, { fields }, database);
  const review = () =>
    getReviewEnvelopeDataForUser(userId, envelopeId, database);
  const signature = field(riley, "signature", 0.1, { width: 0.2 });
  const atLeastThree = { selectionCount: 3, selectionRule: "at_least" };

  // One box of a group, as the editor saves it while the sender works.
  await save([signature, box(0.3, atLeastThree)]);
  assert.match(
    (await review())?.disabledReason ?? "",
    /checkbox group for Riley Recipient has only one box/,
  );

  // Two boxes cannot meet "at least three".
  await save([signature, box(0.3, atLeastThree), box(0.35, atLeastThree)]);
  assert.match(
    (await review())?.disabledReason ?? "",
    /asks for more ticked boxes than it has/,
  );

  // Three boxes can, and the rule is kept on every one of them.
  await save([
    signature,
    box(0.3, atLeastThree),
    box(0.35, atLeastThree),
    box(0.4, atLeastThree),
  ]);

  const reviewed = await review();

  assert.equal(reviewed?.canSend, true, reviewed?.disabledReason ?? "");

  const prepared = await getPrepareEnvelopeDataForUser(userId, envelopeId, {
    database,
  });
  const boxes = prepared?.fields.filter((entry) => entry.type === "checkbox");

  assert.equal(boxes?.length, 3);
  for (const entry of boxes ?? []) {
    assert.equal(entry.groupId, groupId);
    assert.equal(entry.selectionRule, "at_least");
    assert.equal(entry.selectionCount, 3);
    assert.equal(entry.required, true);
  }

  // Boxes of one group that disagree on the rule are refused.
  await assert.rejects(
    save([
      signature,
      box(0.3, atLeastThree),
      box(0.35, { selectionCount: 2, selectionRule: "at_least" }),
    ]),
    ZodError,
  );
});

const refuse = async (): Promise<never> => {
  throw new Error("not used");
};

// The signer types a signature, so nothing touches storage.
const storageService: StorageService = {
  deleteObject: refuse,
  getObject: refuse,
  getObjectStream: refuse,
  headObject: refuse,
  putObject: refuse,
};

const emailService: EmailService = {
  async send(message) {
    return { accepted: [message.to], messageId: "m-1", rejected: [] };
  },
  async sendBatch() {
    throw new Error("not used");
  },
};

async function createSentEnvelope() {
  const userId = await createUser();
  const envelopeId = randomUUID();
  const rileyId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const link = await issueSigningLink({ expiresInSeconds: 60, issuedAt: now });

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at
      ) values ($1, $2, 'Survey', 'sent', $3, 'survey.pdf', 10, 1, $4, $5)
    `,
    [envelopeId, userId, `test/${envelopeId}.pdf`, "a".repeat(64), now],
  );
  await database.query(
    `
      insert into signers (
        id, envelope_id, name, email, sign_order, status,
        signing_token_hash, signing_token_expires_at, last_notified_at
      ) values ($1, $2, 'Riley Recipient', $3, 1, 'notified', $4, $5, $6)
    `,
    [
      rileyId,
      envelopeId,
      `${rileyId}@example.test`,
      link.tokenHash,
      link.exp,
      now,
    ],
  );
  // A second signer, so the first one's signature does not seal the
  // document (which would read the PDF from storage).
  await database.query(
    `
      insert into signers (id, envelope_id, name, email, sign_order, status)
      values ($1, $2, 'Casey Second', $3, 2, 'pending')
    `,
    [randomUUID(), envelopeId, `${randomUUID()}@example.test`],
  );

  return { envelopeId, link, rileyId };
}

test("a signer must tick as many boxes of each group as its rule asks", async () => {
  const { envelopeId, link, rileyId } = await createSentEnvelope();
  const signatureId = randomUUID();
  // "Tick at least two" of three boxes, and "tick at most one" of two.
  const atLeast = [randomUUID(), randomUUID(), randomUUID()];
  const atMost = [randomUUID(), randomUUID()];

  await database.query(
    `
      insert into fields (
        id, envelope_id, signer_id, type, page, x, y, width, height,
        required, group_id, selection_rule, selection_count
      ) values
        ($1, $8, $9, 'signature', 1, 0.1, 0.1, 0.2, 0.1, true, null, null, null),
        ($2, $8, $9, 'checkbox', 1, 0.1, 0.3, 0.03, 0.03, true, 'a', 'at_least', 2),
        ($3, $8, $9, 'checkbox', 1, 0.1, 0.35, 0.03, 0.03, true, 'a', 'at_least', 2),
        ($4, $8, $9, 'checkbox', 1, 0.1, 0.4, 0.03, 0.03, true, 'a', 'at_least', 2),
        ($5, $8, $9, 'checkbox', 1, 0.1, 0.5, 0.03, 0.03, false, 'b', 'at_most', 1),
        ($6, $8, $9, 'checkbox', 1, 0.1, 0.55, 0.03, 0.03, false, 'b', 'at_most', 1),
        ($7, $8, $9, 'checkbox', 1, 0.1, 0.6, 0.03, 0.03, true, null, null, null)
    `,
    [signatureId, ...atLeast, ...atMost, randomUUID(), envelopeId, rileyId],
  );

  // The signing page is told each group's rule.
  const payload = await getSigningPayloadForToken(link.token, { database });

  assert.ok(payload && "currentSignerFields" in payload);

  const shownRules = new Map(
    payload.currentSignerFields
      .filter((entry) => entry.groupId)
      .map((entry) => [
        entry.id,
        `${entry.selectionRule ?? ""}:${String(entry.selectionCount)}`,
      ]),
  );

  assert.equal(shownRules.get(atLeast[0]!), "at_least:2");
  assert.equal(shownRules.get(atMost[1]!), "at_most:1");

  await recordSignerConsent(
    link.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );

  const lone = (
    await database.query<{ id: string }>(
      `select id from fields where envelope_id = $1 and type = 'checkbox' and group_id is null`,
      [envelopeId],
    )
  ).rows[0]!.id;
  const submit = (ticked: string[]) =>
    submitSigningForToken(
      link.token,
      {
        clientTimezoneOffsetMinutes: 0,
        fields: [
          {
            fieldId: signatureId,
            inputMethod: "typed",
            type: "signature",
            value: "Riley Recipient",
          },
          ...[...atLeast, ...atMost, lone].map((fieldId) => ({
            checked: ticked.includes(fieldId),
            fieldId,
            type: "checkbox",
          })),
        ],
      },
      { database, emailService, storageService },
    );
  const refusedWith = (message: RegExp) => (error: unknown) =>
    error instanceof SigningMutationError &&
    error.statusCode === 400 &&
    message.test(error.message);

  // One box of "at least two" is not enough.
  await assert.rejects(
    submit([atLeast[0]!, lone]),
    refusedWith(/Tick at least 2 boxes in each checkbox group/),
  );
  // Two boxes of "at most one" are too many.
  await assert.rejects(
    submit([atLeast[0]!, atLeast[1]!, ...atMost, lone]),
    refusedWith(/Tick at most 1 box in each checkbox group/),
  );
  // A required checkbox of its own must still be ticked.
  await assert.rejects(
    submit([atLeast[0]!, atLeast[1]!]),
    refusedWith(/Complete all required fields/),
  );

  // Two of the first group, none of the second: both rules are met.
  await submit([atLeast[0]!, atLeast[2]!, lone]);

  const stored = await database.query<{ checked: boolean; id: string }>(
    `select id, checked from fields where envelope_id = $1 and type = 'checkbox'`,
    [envelopeId],
  );
  const checked = new Map(stored.rows.map((row) => [row.id, row.checked]));

  assert.deepEqual(
    [...atLeast, ...atMost, lone].map((id) => checked.get(id)),
    [true, false, true, false, false, true],
  );
});

test("the database keeps selection rules on grouped checkboxes only", async () => {
  const { envelopeId, rileyId } = await createSentEnvelope();
  const insert = (
    type: string,
    groupId: string | null,
    rule: string | null,
    count: number | null,
  ) =>
    database.query(
      `
        insert into fields (
          id, envelope_id, signer_id, type, page, x, y, width, height,
          group_id, selection_rule, selection_count
        ) values ($1, $2, $3, $4, 1, 0.1, 0.1, 0.03, 0.03, $5, $6, $7)
      `,
      [randomUUID(), envelopeId, rileyId, type, groupId, rule, count],
    );
  const refused = /fields_selection_rule_only_on_checkbox_groups/;

  await insert("checkbox", "g", "at_least", 1);
  await insert("checkbox", "g", "all", null);
  await assert.rejects(insert("checkbox", null, "at_least", 1), refused);
  await assert.rejects(insert("checkbox", "g", null, null), refused);
  await assert.rejects(insert("checkbox", "g", "exactly", null), refused);
  await assert.rejects(insert("checkbox", "g", "all", 2), refused);
  await assert.rejects(insert("checkbox", "g", "most", 1), refused);
  await assert.rejects(insert("radio", "g", "at_least", 1), refused);
  await assert.rejects(
    insert("text", "g", null, null),
    /fields_group_only_on_choices/,
  );
  await assert.rejects(
    insert("radio", null, null, null),
    /fields_group_only_on_choices/,
  );
});
