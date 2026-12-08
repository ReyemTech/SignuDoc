import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type pg from "pg";
import {
  createSignerPacket,
  fixtureLink,
} from "../../e2e/support/signer-packet-fixture.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import * as signing from "./signing.ts";
import { createStorageService } from "./services/storage.ts";

let database: pg.Pool;
let dir: string;
const userId = randomUUID();
const ack = { acknowledged: true, clientTimezoneOffsetMinutes: 0 };
before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  dir = await mkdtemp(path.join(tmpdir(), "packet-signing-"));
  Object.assign(process.env, {
    MULTI_DOCUMENT_ENVELOPES_ENABLED: "true",
    BETTER_AUTH_SECRET: "packet4-fixture-secret-for-durable-email-and-jobs",
    CRON_SECRET: "packet-signing-test-only",
    DURABLE_JOBS_ENABLED: "true",
    APP_URL: "https://sign.example.test",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: dir,
    EMAIL_DRIVER: "capture",
    EMAIL_CAPTURE_DIR: path.join(dir, "outbox"),
  });
  await database.query(
    'insert into public."user" (id,name,email) values ($1,$2,$3)',
    [userId, "Packet Sender", userId + "@example.test"],
  );
});
after(async () => {
  await database.query('delete from public."user" where id=$1', [userId]);
  await database.end();
  await rm(dir, { force: true, recursive: true });
});

test("a signer completes only required fields assigned across their documents", async () => {
  const p = await createSignerPacket(database, userId);
  const payload = await signing.getSigningPayloadForToken(p.token, {
    database,
  });
  assert.deepEqual(
    payload.documents?.map((d) => d.id),
    p.documentIds,
  );
  assert.deepEqual(
    new Set(payload.currentSignerFields.map((f) => f.documentId)),
    new Set(p.documentIds.slice(0, 2)),
  );
  assert.equal(payload.documents?.[1].pages[0].widthPt, 792);
  const sources = await database.query(
    "select id,source_pdf_hash,source_pdf_filename from envelope_documents where envelope_id=$1 order by display_order",
    [p.envelopeId],
  );
  for (const source of sources.rows) {
    const pdf = await signing.getSigningDocumentForToken(p.token, {
      database,
      documentId: source.id,
    });
    assert.equal(
      createHash("sha256").update(pdf.body).digest("hex"),
      source.source_pdf_hash,
    );
    assert.equal(pdf.filename, source.source_pdf_filename);
  }
  const otherPacket = await createSignerPacket(database, userId);
  await assert.rejects(
    signing.getSigningDocumentForToken(p.token, {
      database,
      documentId: otherPacket.documentIds[0],
    }),
    /document/i,
  );
  const pendingReviewerToken = await fixtureLink(database, p.reviewerId);
  await assert.rejects(
    signing.completeReadOnlyReviewForToken(pendingReviewerToken, ack, {
      database,
    }),
    signing.SigningAccessError,
  );
  await signing.recordSignerConsent(
    p.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );
  await assert.rejects(
    signing.completeReadOnlyReviewForToken(p.token, ack, { database }),
    /field|review/i,
  );
  const fields = p.fieldIds.map((fieldId) => ({
    fieldId,
    type: "signature",
    inputMethod: "typed",
    value: "Packet Signer",
  }));
  await assert.rejects(
    signing.submitSigningForToken(
      p.token,
      { clientTimezoneOffsetMinutes: 0, fields: fields.slice(0, 1) },
      { database },
    ),
    /required/i,
  );
  await signing.submitSigningForToken(
    p.token,
    { clientTimezoneOffsetMinutes: 0, fields },
    { database },
  );
  assert.deepEqual(
    (
      await database.query(
        "select status from signers where envelope_id=$1 order by sign_order",
        [p.envelopeId],
      )
    ).rows,
    [{ status: "signed" }, { status: "notified" }],
  );
  const reviewer = await fixtureLink(database, p.reviewerId);
  await signing.completeReadOnlyReviewForToken(reviewer, ack, { database });
  assert.equal(
    (
      await database.query(
        "select finalization_pending from envelopes where id=$1",
        [p.envelopeId],
      )
    ).rows[0].finalization_pending,
    true,
  );
});

test("a no-field signer completes a read-only review with a review_completed event and no signed event", async () => {
  const p = await createSignerPacket(database, userId, { reviewerFirst: true });
  const payload = await signing.getSigningPayloadForToken(p.token, {
    database,
  });
  assert.ok(payload.reviewUrl);
  assert.deepEqual(payload.currentSignerFields, []);
  await assert.rejects(
    signing.submitSigningForToken(
      p.token,
      { clientTimezoneOffsetMinutes: 0, fields: [] },
      { database },
    ),
  );
  await assert.rejects(
    signing.completeReadOnlyReviewForToken(
      p.token,
      { ...ack, acknowledged: false },
      { database },
    ),
  );
  const result = await signing.completeReadOnlyReviewForToken(p.token, ack, {
    database,
  });
  assert.match(result.redirectPath, /reviewed=1/);
  assert.deepEqual(
    (
      await database.query("select status,signed_at from signers where id=$1", [
        p.reviewerId,
      ])
    ).rows,
    [{ status: "reviewed", signed_at: null }],
  );
  const events = await database.query(
    "select event,metadata from audit_events where envelope_id=$1 and event in ('signed','review_completed','consented')",
    [p.envelopeId],
  );
  assert.deepEqual(
    events.rows.map((row) => row.event),
    ["review_completed"],
  );
  assert.equal(events.rows[0].metadata.signatureMethods, undefined);
});

test("review completion advances the same signing step exactly once", async () => {
  const p = await createSignerPacket(database, userId, { reviewerFirst: true });
  const results = await Promise.allSettled(
    [1, 2].map(() =>
      signing.completeReadOnlyReviewForToken(p.token, ack, { database }),
    ),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual(
    (
      await database.query(
        "select status from signers where envelope_id=$1 order by sign_order",
        [p.envelopeId],
      )
    ).rows,
    [{ status: "reviewed" }, { status: "notified" }],
  );
  assert.equal(
    (
      await database.query(
        "select id from audit_events where envelope_id=$1 and event='review_completed'",
        [p.envelopeId],
      )
    ).rowCount,
    1,
  );
});

test("a simple signer must answer each document's radio question when group IDs match", async () => {
  const packet = await createSignerPacket(database, userId, {
    radioChoices: true,
  });
  await signing.recordSignerConsent(
    packet.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );
  const signatures = packet.fieldIds.map((fieldId) => ({
    fieldId,
    type: "signature",
    inputMethod: "typed",
    value: "Packet Signer",
  }));
  const submit = (answers: string[]) =>
    signing.submitSigningForToken(
      packet.token,
      {
        clientTimezoneOffsetMinutes: 0,
        fields: [
          ...signatures,
          ...answers.map((fieldId) => ({
            fieldId,
            type: "radio",
            checked: true,
          })),
        ],
      },
      { database },
    );
  const answer = (doc: string, label: string) =>
    packet.choices.find(
      (field) => field.documentId === doc && field.label === label,
    )!.id!;
  const firstYes = answer(packet.documentIds[0], "Yes");
  const firstNo = answer(packet.documentIds[0], "No");
  const secondNo = answer(packet.documentIds[1], "No");
  await assert.rejects(submit([firstYes]), /required/i);
  await assert.rejects(submit([firstYes, firstNo, secondNo]), /only one/i);
  await submit([firstYes, secondNo]);
  assert.deepEqual(
    (
      await database.query(
        "select document_id,label from fields where envelope_id=$1 and checked order by label desc",
        [packet.envelopeId],
      )
    ).rows,
    [
      { document_id: packet.documentIds[0], label: "Yes" },
      { document_id: packet.documentIds[1], label: "No" },
    ],
  );
});

test("finalizes each source PDF independently with its matching fields when durable jobs are disabled", async () => {
  const p = await createSignerPacket(database, userId);
  await signing.recordSignerConsent(
    p.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );
  const placement = (
    await database.query<{ id: string; document_id: string }>(
      "SELECT id,document_id FROM fields WHERE signer_id=$1",
      [p.signerId],
    )
  ).rows;
  const fields = placement.map(({ id: fieldId, document_id }) => ({
    fieldId,
    type: "signature",
    inputMethod: "typed",
    value:
      document_id === p.documentIds[0]
        ? "First Document Signature"
        : "Second Document Signature",
  }));
  await signing.submitSigningForToken(
    p.token,
    { clientTimezoneOffsetMinutes: 0, fields },
    { database },
  );
  const reviewer = await fixtureLink(database, p.reviewerId);
  process.env.DURABLE_JOBS_ENABLED = "false";
  const storage = createStorageService();
  try {
    await assert.rejects(
      signing.completeReadOnlyReviewForToken(reviewer, ack, {
        database,
        storageService: {
          ...storage,
          async putObject(input) {
            const key = input.key;
            const corrupt =
              key.includes("/" + p.documentIds[1] + "/") &&
              key.endsWith("/final.pdf");
            return storage.putObject({
              ...input,
              body: corrupt ? Uint8Array.of(1) : input.body,
            });
          },
        },
      }),
      /stored.*match/i,
    );
    assert.equal(
      (
        await database.query(
          "SELECT count(*) FROM envelope_documents WHERE envelope_id=$1 AND signed_pdf_key IS NOT NULL",
          [p.envelopeId],
        )
      ).rows[0].count,
      0,
    );
    await signing.completeReadOnlyReviewForToken(reviewer, ack, { database });
  } finally {
    process.env.DURABLE_JOBS_ENABLED = "true";
  }
  const docs = (
    await database.query(
      "SELECT signed_pdf_key,signed_pdf_sha256 FROM envelope_documents WHERE envelope_id=$1 ORDER BY display_order",
      [p.envelopeId],
    )
  ).rows;
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  for (const [i, doc] of docs.entries()) {
    assert.ok(doc.signed_pdf_key);
    const { body } = await storage.getObject(doc.signed_pdf_key);
    assert.equal(
      createHash("sha256").update(body).digest("hex"),
      doc.signed_pdf_sha256,
    );
    const pdf = await getDocument({
      data: body.slice(),
      useSystemFonts: false,
      verbosity: 0,
    }).promise;
    const text = (await (await pdf.getPage(1)).getTextContent()).items
      .map((item: { str?: string }) => item.str)
      .join(" ");
    assert.equal(text.includes("First Document Signature"), i === 0);
    assert.equal(text.includes("Second Document Signature"), i === 1);
    assert.ok(pdf.numPages >= 2);
    await pdf.destroy();
  }
});
