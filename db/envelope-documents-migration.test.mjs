import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  openTestDatabase,
  waitUntilBlockedBy,
} from "../src/lib/db/test-database.ts";

test(
  "document migration preserves legacy artifacts, geometry and provider sessions",
  {
    // The plain unit suite runs without Postgres. The DB suite also runs this case.
    skip:
      process.env.npm_lifecycle_event === "test" &&
      !process.env.E2E_DATABASE_URL,
  },
  async () => {
    const pool = await openTestDatabase();
    const client = await pool.connect();
    const schema = "migration_" + randomUUID().replaceAll("-", "");
    async function apply(name) {
      const sql = await readFile(
        new URL(`./migrations/${name}.sql`, import.meta.url),
        "utf8",
      );
      await client.query(sql.replaceAll("public.", schema + "."));
    }
    try {
      await client.query("begin");
      await client.query(`create schema ${schema}`);
      await client.query(`set local search_path to ${schema}`);
      for (const name of [
        "20260325160428_init",
        "20261112060000_settings_and_roles",
        "20261113090000_signature_evidence",
        "20261116090000_signer_signatures",
        "20261202100000_request_evidence_events",
      ])
        await apply(name);

      await client.query(`
      insert into "user" (id, name, email) values ('user', 'Sender', 'sender@example.test');
      insert into envelopes (id, user_id, title, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, signed_pdf_key, signed_pdf_sha256,
        revision_key, revision_sha256, evidence_key)
      values ('env', 'user', 'Agreement', 'old/input', 'series.pdf', 4571, 2, repeat('a',64),
        'old/output', repeat('b',64), 'old/revision', repeat('c',64), 'old/evidence');
      insert into signers (id, envelope_id, name, email, sign_order)
      values ('s', 'env', 'Signer', 's@example.test', 1);
      insert into envelope_pages (id,envelope_id,page_number,width_pt,height_pt)
      values ('p1','env',1,612,792), ('p2','env',2,144,288);
      insert into fields (id,envelope_id,signer_id,type,page,x,y,width,height)
      values ('f','env','s','signature',2,.25,.125,.5,.25);
      insert into provider_signing_sessions (id,envelope_id,signer_id,provider,level,
        revision_key,content_digest,secret_data,submitted_at,created_at,expires_at)
      values ('session','env','s','provider','advanced','prepared','digest','sealed',1,1,2);
    `);
      const before = (await client.query("select * from envelopes")).rows;
      await apply("20261207130000_envelope_documents");
      const documents = (await client.query("select * from envelope_documents"))
        .rows;
      assert.equal(documents.length, 1);
      const doc = documents[0];
      assert.deepEqual(doc, {
        id: doc.id,
        envelope_id: "env",
        display_order: 1,
        source_pdf_key: "old/input",
        source_pdf_filename: "series.pdf",
        source_pdf_size_bytes: before[0].source_pdf_size_bytes,
        page_count: 2,
        source_pdf_hash: "a".repeat(64),
        signed_pdf_key: "old/output",
        signed_pdf_sha256: "b".repeat(64),
        provider_revision_key: "old/revision",
        provider_revision_sha256: "c".repeat(64),
      });
      assert.deepEqual(
        (await client.query("select * from envelopes")).rows,
        before,
      );
      assert.deepEqual(
        (
          await client.query(
            "select document_id, page_number, width_pt, height_pt from envelope_pages order by page_number",
          )
        ).rows,
        [
          {
            document_id: doc.id,
            page_number: 1,
            width_pt: 612,
            height_pt: 792,
          },
          {
            document_id: doc.id,
            page_number: 2,
            width_pt: 144,
            height_pt: 288,
          },
        ],
      );
      assert.deepEqual(
        (
          await client.query(
            "select document_id,page,x,y,width,height from fields",
          )
        ).rows,
        [
          {
            document_id: doc.id,
            page: 2,
            x: 0.25,
            y: 0.125,
            width: 0.5,
            height: 0.25,
          },
        ],
      );
      assert.deepEqual(
        (
          await client.query(
            "select document_id,revision_key from provider_signing_sessions",
          )
        ).rows,
        [{ document_id: doc.id, revision_key: "prepared" }],
      );
      await client.query(`update signers set status='reviewed' where id='s'`);
      await client.query(`insert into audit_events(id,envelope_id,event,actor_type)
        values ('ack','env','review_completed','signer')`);
      assert.deepEqual(
        (await client.query("select status,signed_at from signers")).rows,
        [{ status: "reviewed", signed_at: null }],
      );
    } finally {
      await client.query("rollback");
      client.release();
      await pool.end();
    }
  },
);

test(
  "a post-migration legacy writer mirrors certificate references for its sole document",
  {
    skip:
      process.env.npm_lifecycle_event === "test" &&
      !process.env.E2E_DATABASE_URL,
  },
  async () => {
    const pool = await openTestDatabase();
    const tx = await pool.connect();
    const id = randomUUID();
    const user = randomUUID();
    try {
      await tx.query("begin");
      await tx.query('insert into "user"(id,name,email) values($1,$1,$2)', [
        user,
        user + "@test.example",
      ]);
      await tx.query(
        `insert into envelopes(id,user_id,title,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,source_pdf_hash)
      values($1,$2,'Legacy writer','source.pdf','source.pdf',100,1,repeat('a',64))`,
        [id, user],
      );
      const columns = "evidence_key,evidence_sha256,recipient_evidence_sha256";
      const read = async () =>
        (
          await tx.query(
            "select " +
              columns +
              " from envelope_documents where envelope_id=$1 order by display_order",
            [id],
          )
        ).rows;
      await tx.query(
        `update envelopes set status='completed',signed_pdf_key='old/final.pdf',signed_pdf_sha256=repeat('b',64),
      evidence_key='old/certificates/internal.pdf',evidence_sha256=repeat('c',64),recipient_evidence_sha256=repeat('d',64) where id=$1`,
        [id],
      );
      const expected = {
        evidence_key: "old/certificates/internal.pdf",
        evidence_sha256: "c".repeat(64),
        recipient_evidence_sha256: "d".repeat(64),
      };
      assert.deepEqual(await read(), [expected]);
      await tx.query(
        "update envelopes set evidence_key='old/evidence/internal.json' where id=$1",
        [id],
      );
      expected.evidence_key = "old/evidence/internal.json";
      assert.deepEqual(await read(), [expected]);
      await tx.query(
        `insert into envelope_documents(id,envelope_id,display_order,source_pdf_key,source_pdf_filename,source_pdf_size_bytes,page_count,source_pdf_hash)
      values($1,$2,2,'other.pdf','other.pdf',10,1,repeat('e',64))`,
        [randomUUID(), id],
      );
      await tx.query(
        "update envelopes set evidence_key='ignore/packet/internal.pdf' where id=$1",
        [id],
      );
      assert.deepEqual(await read(), [
        expected,
        {
          evidence_key: null,
          evidence_sha256: null,
          recipient_evidence_sha256: null,
        },
      ]);
    } finally {
      await tx.query("rollback");
      tx.release();
      await pool.end();
    }
  },
);

test(
  "cleanup migration moves queued live outputs and routes legacy inserts at commit",
  {
    skip:
      process.env.npm_lifecycle_event === "test" &&
      !process.env.E2E_DATABASE_URL,
  },
  async () => {
    const pool = await openTestDatabase();
    const tx = await pool.connect();
    const schema = "migration_" + randomUUID().replaceAll("-", "");
    const migration = await readFile(
      new URL(
        "./migrations/20261207152000_guarded_finalization_output_cleanup.sql",
        import.meta.url,
      ),
      "utf8",
    );
    try {
      await tx.query("begin");
      await tx.query(`create schema ${schema}`);
      await tx.query(`set local search_path to ${schema}`);
      await tx.query(`
        create table envelopes (id text primary key);
        create table pending_file_deletions (storage_key text primary key, envelope_id text, queued_at bigint, last_tried_at bigint);
        insert into envelopes values ('live'), ('purging');
      `);
      const base = "users/user/envelopes/";
      const oldLive = base + "live/final.pdf";
      const retired = base + "retired/certificates/internal.pdf";
      const newLive = base + "live/documents/doc-A/certificates/recipient.pdf";
      const purging = base + "purging/documents/doc-B/final.pdf";
      const attempt = base + "live/finalization/lease/final.pdf";
      const insert = (key) =>
        tx.query(
          "insert into pending_file_deletions values ($1,$2,1234,5678)",
          [key, key.split("/")[3]],
        );
      await insert(oldLive);
      await insert(retired);
      await tx.query(migration.replaceAll("public.", schema + "."));
      const followUp = await readFile(
        new URL(
          "./migrations/20261207171000_guard_retired_fixed_output_keys.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await tx.query(followUp.replaceAll("public.", schema + "."));
      await insert(newLive);
      await insert(purging);
      await insert(attempt);
      await tx.query("delete from envelopes where id='purging'");
      await tx.query("set constraints all immediate");
      const rows = (
        await tx.query(
          "select storage_key, queued_at::int, last_tried_at::int from pending_finalization_output_deletions order by storage_key",
        )
      ).rows;
      assert.deepEqual(
        rows,
        [newLive, oldLive, purging, retired].sort().map((storage_key) => ({
          storage_key,
          queued_at: 1234,
          last_tried_at: 5678,
        })),
      );
      const legacy = (
        await tx.query(
          "select storage_key from pending_file_deletions order by storage_key",
        )
      ).rows;
      assert.deepEqual(
        legacy.map((r) => r.storage_key),
        [attempt],
      );
    } finally {
      await tx.query("rollback");
      tx.release();
      await pool.end();
    }
  },
);

test(
  "retired output cutover waits for a legacy sweep before locking its queue",
  {
    skip:
      process.env.npm_lifecycle_event === "test" &&
      !process.env.E2E_DATABASE_URL,
  },
  async () => {
    const pool = await openTestDatabase();
    const sweeper = await pool.connect();
    const migrator = await pool.connect();
    const schema = "retired_cutover_" + randomUUID().replaceAll("-", "");
    const queued = schema + ".pending_file_deletions";
    const guarded = schema + ".pending_finalization_output_deletions";
    const migration = await readFile(
      new URL(
        "./migrations/20261207171000_guard_retired_fixed_output_keys.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const selected = "users/old/envelopes/gone/final.pdf";
    const retained =
      "users/old/envelopes/gone/documents/2/certificates/recipient.pdf";
    let migrating;
    try {
      await pool.query(
        `create schema ${schema}; create table ${queued} (like public.pending_file_deletions including all); create table ${guarded} (like public.pending_finalization_output_deletions including all)`,
      );
      await pool.query(
        `insert into ${queued}(storage_key,envelope_id,queued_at) select key,'gone',1 from unnest($1::text[]) as key`,
        [[selected, retained]],
      );
      await sweeper.query("begin");
      await sweeper.query("select pg_advisory_xact_lock(746108323::bigint)");
      await migrator.query("begin");
      migrating = migrator.query(migration.replaceAll("public.", schema + "."));
      await waitUntilBlockedBy(pool, sweeper);
      await sweeper.query("set local lock_timeout='1s'");
      await sweeper.query(`delete from ${queued} where storage_key=$1`, [
        selected,
      ]);
      await sweeper.query("commit");
      await migrating;
      await migrator.query("commit");
      assert.equal((await pool.query(`select 1 from ${queued}`)).rowCount, 0);
      assert.deepEqual(
        (await pool.query(`select storage_key from ${guarded}`)).rows,
        [{ storage_key: retained }],
      );
    } finally {
      await sweeper.query("rollback");
      await migrating?.catch(() => undefined);
      await migrator.query("rollback");
      await pool.query(`drop schema if exists ${schema} cascade`);
      sweeper.release();
      migrator.release();
      await pool.end();
    }
  },
);
