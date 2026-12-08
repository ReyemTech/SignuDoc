import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import type pg from "pg";
import {
  createSignerPacket,
  fixtureLink,
} from "../../e2e/support/signer-packet-fixture.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "./electronic-records-disclosure.ts";
import { openTestDatabase } from "./db/test-database.ts";
import {
  createRecipientDownloadLink,
  DocumentSelectionRequired,
  getPublicEnvelopeDownloadForToken,
  getSenderEnvelopeDownload,
  renewRecipientDownloadLinks,
  signerCompletionState,
} from "./downloads.ts";
import {
  completeReadOnlyReviewForToken,
  recordSignerConsent,
  submitSigningForToken,
} from "./signing.ts";
import { createStorageService } from "./services/storage.ts";
import * as verification from "./public-verification.ts";
import { verifyDocumentHash } from "./verify.ts";

let database: pg.Pool;
let dir: string;
const userId = randomUUID();
let packet: Awaited<ReturnType<typeof createSignerPacket>>;
let documents: {
  id: string;
  signed_pdf_key: string;
  signed_pdf_sha256: string;
}[];
const names = ["Agreement.pdf", "Schedule.pdf", "Agreement (2).pdf"];
let receipt: string;

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  dir = await mkdtemp(path.join(tmpdir(), "packet-delivery-"));
  Object.assign(process.env, {
    APP_URL: "https://sign.example.test",
    MULTI_DOCUMENT_ENVELOPES_ENABLED: "true",
    DURABLE_JOBS_ENABLED: "false",
    EMAIL_DRIVER: "capture",
    EMAIL_CAPTURE_DIR: path.join(dir, "mail"),
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: dir,
    BETTER_AUTH_SECRET: "test-only-packet-completion-signing-secret",
  });
  await database.query(
    'insert into public."user" (id,name,email) values ($1,$2,$3)',
    [userId, "Sender", userId + "@example.test"],
  );
  packet = await createSignerPacket(database, userId, { delivery: true });
  await recordSignerConsent(
    packet.token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );
  const submission = await submitSigningForToken(
    packet.token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: packet.fieldIds.map((fieldId) => ({
        fieldId,
        type: "signature",
        inputMethod: "typed",
        value: "Signer",
      })),
    },
    { database },
  );
  receipt = new URL(
    submission.redirectPath,
    "https://sign.example.test",
  ).searchParams.get("copy")!;
  await completeReadOnlyReviewForToken(
    await fixtureLink(database, packet.reviewerId),
    { acknowledged: true, clientTimezoneOffsetMinutes: 0 },
    { database },
  );
  documents = (
    await database.query(
      "select id,signed_pdf_key,signed_pdf_sha256 from envelope_documents where envelope_id=$1 order by display_order",
      [packet.envelopeId],
    )
  ).rows;
});
after(async () => {
  if (database) {
    await database.query('delete from public."user" where id=$1', [userId]);
    await database.end();
  }
  if (dir) await rm(dir, { force: true, recursive: true });
});

test("sender, every signer, and copy recipients can download every completed document", async () => {
  const storage = createStorageService();
  const parties = (
    await database.query("select id from signers where envelope_id=$1", [
      packet.envelopeId,
    ])
  ).rows;
  assert.equal(parties.length, 3);
  for (const doc of documents) {
    const sender = await getSenderEnvelopeDownload(
      userId,
      packet.envelopeId,
      "signed",
      { database, documentId: doc.id },
    );
    assert.equal(sender.key, doc.signed_pdf_key);
    for (const party of parties) {
      const link = await createRecipientDownloadLink(
        {
          envelopeId: packet.envelopeId,
          signerId: party.id,
          fileType: "signed",
        },
        { database },
      );
      const file = await getPublicEnvelopeDownloadForToken(link.token, {
        database,
        documentId: doc.id,
      });
      assert.equal(
        createHash("sha256")
          .update((await storage.getObject(file.key)).body)
          .digest("hex"),
        doc.signed_pdf_sha256,
      );
      assert.equal(file.signerId, party.id);
    }
  }
});
test("a browser completion receipt is bound to its signer and expires separately from email links", async () => {
  assert.deepEqual(
    (
      await signerCompletionState(packet.token, receipt, database)
    ).documents.map((d) => d.filename),
    names,
  );
  assert.deepEqual(
    await signerCompletionState(randomUUID(), receipt, database),
    { documents: [], preparing: false },
  );
  assert.deepEqual(
    await signerCompletionState(packet.token, undefined, database),
    { documents: [], preparing: false },
  );
  await database.query(
    "update signers set completion_download_expires_at=0 where id=$1",
    [packet.signerId],
  );
  assert.deepEqual(
    await signerCompletionState(packet.token, receipt, database),
    { documents: [], preparing: false },
  );
  await assert.rejects(
    getPublicEnvelopeDownloadForToken(receipt, {
      documentId: documents[1].id,
      database,
    }),
    /expired/,
  );
});

test("document certificates give recipients the redacted bytes and the sender the internal bytes", async () => {
  const d = documents[1];
  const hashes = (
    await database.query(
      "select evidence_sha256 as internal,recipient_evidence_sha256 as redacted from envelope_documents where id=$1",
      [d.id],
    )
  ).rows[0];
  const token = await createRecipientDownloadLink(
    {
      fileType: "evidence",
      envelopeId: packet.envelopeId,
      signerId: packet.reviewerId,
    },
    { database },
  );
  const files = [
    await getSenderEnvelopeDownload(userId, packet.envelopeId, "evidence", {
      documentId: d.id,
      database,
    }),
    await getPublicEnvelopeDownloadForToken(token.token, {
      documentId: d.id,
      database,
    }),
  ];
  assert.notEqual(files[0].key, files[1].key);
  for (const [i, file] of files.entries()) {
    const bytes = (await createStorageService().getObject(file.key)).body;
    const hash = createHash("sha256").update(bytes).digest("hex");
    assert.equal(hash, i === 0 ? hashes.internal : hashes.redacted);
    const match = await verifyDocumentHash(hash, database);
    assert.ok(
      match.match &&
        !match.envelopeDeleted &&
        match.documentId === d.id &&
        match.fileKind === "certificate",
    );
  }
});
test("an envelope-level packet download lists the ordered filenames and output status", async () => {
  await assert.rejects(
    getSenderEnvelopeDownload(userId, packet.envelopeId, "signed", {
      database,
    }),
    (error) => {
      assert.ok(error instanceof DocumentSelectionRequired);
      assert.deepEqual(
        error.documents.map((d) => [d.id, d.sourceFilename, d.outputStatus]),
        documents.map((doc, i) => [
          doc.id,
          ["Agreement.pdf", "Schedule.pdf", "Agreement.pdf"][i],
          "available",
        ]),
      );
      return true;
    },
  );
});

test("duplicate filenames are safely disambiguated", async () => {
  const files = await Promise.all(
    documents.map((doc) =>
      getSenderEnvelopeDownload(userId, packet.envelopeId, "signed", {
        database,
        documentId: doc.id,
      }),
    ),
  );
  assert.deepEqual(
    files.map((file) => file.fileName),
    names,
  );
});
test("a signer token cannot fetch documents from another envelope", async () => {
  const other = await createSignerPacket(database, userId);
  const token = (
    await createRecipientDownloadLink(
      {
        envelopeId: packet.envelopeId,
        signerId: packet.signerId,
        fileType: "signed",
      },
      { database },
    )
  ).token;
  await assert.rejects(
    getPublicEnvelopeDownloadForToken(token, {
      database,
      documentId: other.documentIds[0],
    }),
    /not found/i,
  );
  await assert.rejects(
    getSenderEnvelopeDownload(userId, packet.envelopeId, "signed", {
      database,
      documentId: other.documentIds[0],
    }),
    /not found/i,
  );
});
test("completion copies include every output for every watcher", async () => {
  const messages = await Promise.all(
    (await readdir(path.join(dir, "mail"))).map(async (name) =>
      JSON.parse(await readFile(path.join(dir, "mail", name), "utf8")),
    ),
  );
  for (const recipient of [
    "signer@example.test",
    `reviewer-${userId}@example.test`,
    `watcher-${userId}@example.test`,
  ]) {
    const message = messages.find(
      (m) =>
        m.template === "completion_notification" && m.to.includes(recipient),
    );
    assert.ok(message);
    for (const [index, doc] of documents.entries()) {
      assert.ok(
        message.attachments.some(
          (a: { filename: string; sha256: string }) =>
            a.filename === names[index] && a.sha256 === doc.signed_pdf_sha256,
        ),
      );
      assert.ok(message.text.includes(doc.id));
    }
  }
});
test("renewal sends all document links only to the original recipient", async () => {
  const signerToken = (
    await createRecipientDownloadLink(
      {
        envelopeId: packet.envelopeId,
        signerId: packet.signerId,
        fileType: "signed",
      },
      { database },
    )
  ).token;
  await renewRecipientDownloadLinks(signerToken, {
    database,
    async sendLinks(data) {
      assert.equal(data.signer.id, packet.signerId);
      assert.deepEqual(
        data.documents.map((d) => d.filename),
        names,
      );
      for (const [i, d] of data.documents.entries()) {
        const url = new URL(d.signedUrl);
        const file = await getPublicEnvelopeDownloadForToken(
          url.pathname.split("/").at(-1)!,
          { database, documentId: url.searchParams.get("documentId") },
        );
        assert.equal(file.key, documents[i].signed_pdf_key);
      }
    },
  });
});
test("document verification binds the token to its exact stored output", async () => {
  const master = verification.createPublicVerificationToken();
  await database.query(
    "update envelopes set public_verification_token_hash=$1 where id=$2",
    [master.tokenHash, packet.envelopeId],
  );
  const doc = documents[1];
  const url = new URL(
    verification.buildDocumentVerificationUrl(
      master.token,
      packet.envelopeId,
      doc.id,
    ),
  );
  const token = url.pathname.split("/").at(-1)!;
  const ids = { envelopeId: packet.envelopeId, documentId: doc.id };
  const verified = await verification.verifyEnvelopeToken(token, database, ids);
  assert.equal(verified?.signedPdfSha256, doc.signed_pdf_sha256);
  assert.equal(verified?.filename, "Schedule.pdf");
  assert.equal(
    await verification.verifyEnvelopeToken(token, database, {
      ...ids,
      documentId: documents[0].id,
    }),
    null,
  );
  assert.equal(
    await verification.verifyEnvelopeToken(token, database, {
      ...ids,
      envelopeId: randomUUID(),
    }),
    null,
  );
  assert.equal(await verification.verifyEnvelopeToken(token, database), null);
  const match = await verifyDocumentHash(doc.signed_pdf_sha256, database);
  assert.ok(
    match.match && !match.envelopeDeleted && match.documentId === doc.id,
  );
  await createStorageService().putObject({
    key: doc.signed_pdf_key,
    body: Buffer.from("changed"),
    contentType: "application/pdf",
  });
  assert.equal(
    await verification.verifyEnvelopeToken(token, database, ids),
    null,
  );
  assert.deepEqual(await verifyDocumentHash(doc.signed_pdf_sha256, database), {
    match: false,
  });
});
