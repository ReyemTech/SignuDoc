import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { createDraftEnvelope } from "./envelopes.ts";
import { createLocalStorageService } from "./services/storage/local.ts";

import "../../db/envelope-documents-migration.test.mjs";
import { listEnvelopeDocuments } from "./envelope-documents.ts";
import { envelopeDocumentPageSchema } from "./schemas/envelope-document.ts";
import {
  auditEventTypeSchema,
  envelopePageSchema,
} from "./schemas/envelope.ts";
import { fieldRecordSchema } from "./schemas/field.ts";
import { signerStatusSchema } from "./schemas/signer.ts";
import { openTestDatabase } from "./db/test-database.ts";

test("legacy writers populate a readable first document throughout rollout", async () => {
  const pool = await openTestDatabase();
  const client = await pool.connect();
  const id = randomUUID();
  try {
    await client.query("begin");
    await client.query('insert into "user" (id,name,email) values ($1,$1,$2)', [
      id,
      id + "@example.test",
    ]);
    await client.query(
      `insert into envelopes
      (id,user_id,title,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,source_pdf_hash)
      values ($1,$1,'Title','old/source','file.pdf',692,1,repeat('a',64))`,
      [id],
    );
    const docs = await listEnvelopeDocuments(client, id);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].sourcePdfKey, "old/source");
    assert.equal(docs[0].sourcePdfHash, "a".repeat(64));
    assert.equal(docs[0].sourcePdfSizeBytes, 692);
    await client.query(
      "update envelopes set signed_pdf_key='old/signed',signed_pdf_sha256=repeat('b',64) where id=$1",
      [id],
    );
    const [final] = await listEnvelopeDocuments(client, id);
    assert.equal(final.signedPdfKey, "old/signed");
    assert.equal(final.signedPdfSha256, "b".repeat(64));
    await client.query(
      "insert into envelope_pages (id,envelope_id,page_number,width_pt,height_pt) values ($1,$1,1,612,792)",
      [id],
    );
    assert.equal(
      (
        await client.query(
          "select document_id from envelope_pages where id=$1",
          [id],
        )
      ).rows[0].document_id,
      final.id,
    );
    const second = randomUUID();
    await client.query(
      `insert into envelope_documents (id,envelope_id,display_order,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,source_pdf_hash)
      values ($1,$2,2,'other','file.pdf',106,1,repeat('c',64))`,
      [second, id],
    );
    await client.query(
      "insert into envelope_pages (id,envelope_id,document_id,page_number,width_pt,height_pt) values ($1,$2,$1,1,100,100)",
      [second, id],
    );
    assert.deepEqual(
      (await listEnvelopeDocuments(client, id)).map((doc) => doc.id),
      [final.id, second],
    );
    await assert.rejects(
      client.query(
        "insert into envelope_pages (id,envelope_id,document_id,page_number,width_pt,height_pt) values ($1,$2,$3,1,100,100)",
        [randomUUID(), id, second],
      ),
      { code: "23505" },
    );
  } finally {
    await client.query("rollback");
    client.release();
    await pool.end();
  }
});

test("the typed records preserve document-local coordinates and distinguish completed reviews", () => {
  const page = {
    documentId: "doc-2",
    pageNumber: 1,
    widthPt: 613,
    heightPt: 792,
  };
  assert.deepEqual(envelopeDocumentPageSchema.parse(page), page);
  assert.deepEqual(envelopePageSchema.parse(page), page);
  const field = {
    signerId: "s",
    documentId: "doc-2",
    type: "signature",
    page: 1,
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    required: true,
    createdAt: 1,
    updatedAt: 1,
  };
  assert.deepEqual(fieldRecordSchema.parse(field), field);
  assert.equal(signerStatusSchema.parse("reviewed"), "reviewed");
  assert.equal(
    auditEventTypeSchema.parse("review_completed"),
    "review_completed",
  );
});

test("a failed source write queues every object that storage cannot immediately remove", async (t) => {
  const previous = process.env.MULTI_DOCUMENT_ENVELOPES_ENABLED;
  t.after(() => {
    if (previous === undefined)
      delete process.env.MULTI_DOCUMENT_ENVELOPES_ENABLED;
    else process.env.MULTI_DOCUMENT_ENVELOPES_ENABLED = previous;
  });
  process.env.MULTI_DOCUMENT_ENVELOPES_ENABLED = "true";
  const pool = await openTestDatabase();
  const keys: string[] = [];
  t.after(async () => {
    await pool.query(
      "delete from pending_file_deletions where storage_key = any($1)",
      [keys],
    );
    await pool.end();
  });
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const source = { body: await pdf.save(), filename: "same.pdf" };
  const storage = {
    ...createLocalStorageService(),
    putObject: async ({ key }: { key: string }) => {
      keys.push(key);
      if (keys.length === 2) throw new Error("injected write failure");
      return { key, bucketName: "test" };
    },
    deleteObject: async () => {
      throw new Error("injected deletion outage");
    },
  };
  await assert.rejects(
    createDraftEnvelope(
      randomUUID(),
      { documents: [source, source], title: "Packet" },
      { database: pool, storageService: storage },
    ),
    /injected write failure/,
  );
  assert.equal(keys.length, 2);
  const queued = await pool.query(
    "select storage_key from pending_file_deletions where storage_key = any($1)",
    [keys],
  );
  assert.deepEqual(
    queued.rows.map((row) => row.storage_key).sort(),
    [...keys].sort(),
  );
});
