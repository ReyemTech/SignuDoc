import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { createDraftEnvelope, deleteDraftEnvelope } from "./envelopes.ts";
import { createLocalStorageService } from "./services/storage/local.ts";

import "../../db/envelope-documents-migration.test.mjs";
import { deletePendingFile } from "./retention.ts";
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
      const intent = await pool.query(
        "select storage_keys from draft_storage_cleanup where $1 = any(storage_keys)",
        [key],
      );
      assert.equal(
        intent.rowCount,
        1,
        "source intent must already be committed before a write starts",
      );
      assert.equal(intent.rows[0].storage_keys.length, 2);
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

test("a source owner fences cleanup until commit and abandoned sources survive restart in the cleanup queue", async (t) => {
  const pool = await openTestDatabase();
  const owner = randomUUID();
  const key = "users/u/envelopes/" + owner + "/original.pdf";
  const rootDir = await mkdtemp(path.join(tmpdir(), "abandoned-source-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const storage = createLocalStorageService({ rootDir });
  const client = await pool.connect();
  t.after(async () => {
    await client.query("rollback");
    client.release();
    await pool.query(
      "delete from pending_file_deletions where storage_key=$1",
      [key],
    );
    await pool.end();
  });
  const recovery = await import("./draft-storage-recovery.ts");
  await recovery.registerDraftSources(pool, owner, [key]);
  await pool.query("update draft_storage_cleanup set due_at=0 where id=$1", [
    owner,
  ]);
  await client.query("begin");
  await recovery.lockDraftSources(client, owner);
  await storage.putObject({
    key,
    body: Buffer.from("private source bytes"),
    contentType: "application/pdf",
  });
  await recovery.recoverDraftStorage(pool, storage);
  assert.equal(
    (
      await pool.query(
        "select 1 from pending_file_deletions where storage_key=$1",
        [key],
      )
    ).rowCount,
    0,
  );
  await client.query("rollback");
  await recovery.recoverDraftStorage(pool, storage);
  assert.equal(
    (
      await pool.query(
        "select 1 from pending_file_deletions where storage_key=$1",
        [key],
      )
    ).rowCount,
    1,
  );
  assert.equal(
    (
      await pool.query("select 1 from draft_storage_cleanup where id=$1", [
        owner,
      ])
    ).rowCount,
    0,
  );
  assert.equal((await storage.headObject(key)).exists, true);
  assert.equal(await deletePendingFile(key, pool, storage), true);
  assert.equal((await storage.headObject(key)).exists, false);
});

test("a failed pending marker release is retried without releasing a later generation", async (t) => {
  const pool = await openTestDatabase();
  const key = "uploads/test/" + randomUUID() + ".pdf";
  const rootDir = await mkdtemp(path.join(tmpdir(), "release-test-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const storage = createLocalStorageService({ rootDir });
  t.after(async () => {
    await pool.end();
  });
  const outage = {
    ...storage,
    releaseClaim: async () => {
      throw new Error("offline");
    },
  };

  const recovery = await import("./draft-storage-recovery.ts");
  for (const replace of [false, true]) {
    const generation = randomUUID();
    const marker = key + ".consumed";
    await recovery.queueClaimRelease(pool, generation, marker);
    await storage.claimObject!(marker, generation);
    await recovery.releaseUnownedUpload({ generation, marker }, outage, pool);
    await pool.query("update draft_storage_cleanup set due_at=0 where id=$1", [
      generation,
    ]);
    assert.equal(
      (
        await pool.query("select 1 from draft_storage_cleanup where id=$1", [
          generation,
        ])
      ).rowCount,
      1,
    );
    const next = randomUUID();
    if (replace) {
      await storage.releaseClaim!(key + ".consumed", generation);
      assert.equal(await storage.claimObject!(key + ".consumed", next), true);
    }
    await recovery.recoverDraftStorage(pool, storage);
    assert.equal(await storage.claimObject!(key + ".consumed", next), !replace);
    await storage.releaseClaim!(key + ".consumed", next);
  }
});

test("draft removal commits all source deletion intents before touching storage", async (t) => {
  const pool = await openTestDatabase();
  const user = randomUUID();
  const id = randomUUID();
  const first = "test/" + id + "/first.pdf";
  const second = "test/" + id + "/second.pdf";
  t.after(async () => {
    await pool.query(
      "delete from pending_file_deletions where envelope_id=$1",
      [id],
    );
    await pool.query('delete from "user" where id=$1', [user]);
    await pool.end();
  });
  await pool.query('insert into "user" (id,name,email) values ($1,$1,$2)', [
    user,
    user + "@example.test",
  ]);
  await pool.query(
    "insert into envelopes (id,user_id,title,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,source_pdf_hash) values ($1,$2,'Draft',$3,'file.pdf',692,1,repeat('a',64))",
    [id, user, first],
  );
  await pool.query(
    "insert into envelope_documents (id,envelope_id,display_order,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,source_pdf_hash) values ($1,$2,2,$3,'second.pdf',692,1,repeat('b',64))",
    [randomUUID(), id, second],
  );
  let queued: string[] = [];
  let remaining: number | null = null;
  const storage = {
    ...createLocalStorageService(),
    deleteObject: async () => {
      if (remaining === null) {
        remaining = (
          await pool.query("select 1 from envelopes where id=$1", [id])
        ).rowCount;
        queued = (
          await pool.query(
            "select storage_key from pending_file_deletions where envelope_id=$1",
            [id],
          )
        ).rows.map((r) => r.storage_key);
      }
    },
  };
  await deleteDraftEnvelope(user, id, {
    database: pool,
    storageService: storage,
  });
  assert.equal(remaining, 0);
  assert.ok(queued.includes(first) && queued.includes(second));
});

test("SIGKILL immediately after pending upload acquisition allows a later draft to consume it", async (t) => {
  const pool = await openTestDatabase();
  const userId = randomUUID();
  const rootDir = await mkdtemp(path.join(tmpdir(), "interrupted-upload-"));
  const key = "uploads/" + userId + "/" + randomUUID() + ".pdf";
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const storage = createLocalStorageService({ rootDir });
  await storage.putObject({
    key,
    body: await pdf.save(),
    contentType: "application/pdf",
  });
  await pool.query('insert into "user" (id,name,email) values ($1,$1,$2)', [
    userId,
    userId + "@example.test",
  ]);
  t.after(async () => {
    await pool.query(
      "delete from pending_file_deletions where storage_key like $1",
      ["users/" + userId + "/%"],
    );
    await pool.query('delete from "user" where id=$1', [userId]);
    await pool.end();
    await rm(rootDir, { recursive: true, force: true });
  });
  const child = fork(
    new URL(
      "./services/storage/fixtures/draft-upload-crash.ts",
      import.meta.url,
    ),
    [],
    {
      execArgv: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON"],
      env: { ...process.env, DATABASE_URL: pool.options.connectionString },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  });
  const paused = once(child, "message", { signal: AbortSignal.timeout(15000) });
  const exited = once(child, "exit");
  child.send({ userId, key, rootDir });
  const [generation] = await Promise.race([paused, exited]);
  assert.equal(typeof generation, "string");
  child.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.equal(
    await storage.claimObject!(key + ".consumed", randomUUID()),
    false,
  );
  const found = await pool.query(
    "update draft_storage_cleanup set due_at=0 where id=$1 or storage_keys[1] like $2 returning id",
    [generation, "users/" + userId + "/%"],
  );
  assert.ok(
    found.rows.some((row) => row.id === generation),
    "release intent must survive the killed writer",
  );
  const { recoverDraftStorage } = await import("./draft-storage-recovery.ts");
  await recoverDraftStorage(pool, storage);
  const { withPendingUploadSources } =
    await import("./services/pending-uploads.ts");
  const { result, ownedReservation } = await withPendingUploadSources(
    userId,
    [{ key, filename: "source.pdf" }],
    storage,
    async (sources) => {
      const ownedReservation = sources[0].reservation;
      assert.ok(ownedReservation);
      const result = await createDraftEnvelope(
        userId,
        { documents: sources, title: "Retried" },
        { database: pool, storageService: storage },
      );
      return { result, ownedReservation };
    },
  );
  assert.equal(result.documents.length, 1);
  assert.equal(
    (
      await pool.query(
        "select id from draft_storage_cleanup where kind='upload_release' and storage_keys[1]=$1",
        [key + ".consumed"],
      )
    ).rowCount,
    0,
    "the commit must retire its release intent",
  );
  const { releaseUnownedUpload } = await import("./draft-storage-recovery.ts");
  await releaseUnownedUpload(ownedReservation, storage, pool);
  await recoverDraftStorage(pool, storage);
  assert.equal(
    await storage.claimObject!(key + ".consumed", randomUUID()),
    false,
    "committed uploads stay consumed",
  );
  // API validation can reject a draft after its source commit. Simulate loss
  // of the request immediately after its compensating delete commits.
  await deleteDraftEnvelope(userId, result.envelope.id, {
    database: pool,
    storageService: storage,
    releaseReservations: [ownedReservation],
  });
  await recoverDraftStorage(pool, storage);
  assert.equal(
    await storage.claimObject!(ownedReservation.marker, randomUUID()),
    true,
  );
});
