import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import {
  createDraftEnvelope,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
} from "./envelopes.ts";
import { handOverSharedTemplates, runRetentionSweep } from "./retention.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import {
  createDraftFromTemplate,
  deleteTemplate,
  getUseTemplateDataForUser,
  listTemplatesForUser,
  saveEnvelopeAsTemplate,
  setTemplateSharing,
  TemplateError,
} from "./templates.ts";

// Templates shared with the owner's teams, against a real Postgres and real
// files: who sees them, who may use, delete and share them, and where they
// go when the owner's account is closed. Run with `npm run test:db`.

let database: pg.Pool;
let storageDir: string;
let storageService: StorageService;
let sourcePdf: Uint8Array;
const createdUsers: string[] = [];
const createdTeams: string[] = [];

before(async () => {
  database = await openTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), "signudoc-shared-templates-"));
  storageService = createStorageService({
    env: { STORAGE_DRIVER: "local", STORAGE_LOCAL_DIR: storageDir },
  });

  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);
  sourcePdf = await pdf.save();
});

after(async () => {
  await database.query(`delete from teams where id = any($1)`, [createdTeams]);
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(storageDir, { force: true, recursive: true });
});

async function createUser(role: "admin" | "user" = "user"): Promise<string> {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, $3)`,
    [userId, `${userId}@example.test`, role],
  );

  return userId;
}

async function createTeam(...members: string[]): Promise<string> {
  const teamId = randomUUID();
  const now = Math.floor(Date.now() / 1000);

  createdTeams.push(teamId);
  await database.query(
    `insert into teams (id, name, created_at, updated_at) values ($1, $2, $3, $3)`,
    [teamId, `Team ${teamId}`, now],
  );

  for (const userId of members) {
    await database.query(
      `insert into team_members (team_id, user_id, added_at) values ($1, $2, $3)`,
      [teamId, userId, now],
    );
  }

  return teamId;
}

/** A template of the owner's with one signer and a signature field. */
async function saveTemplate(owner: string, sharedWithTeams: boolean) {
  const draft = await createDraftEnvelope(
    owner,
    { sourcePdf: { body: sourcePdf, filename: "nda.pdf" }, title: "NDA" },
    { database, storageService },
  );
  const envelopeId = draft.envelope.id;
  const saved = await replaceDraftEnvelopeSigners(
    owner,
    envelopeId,
    { signers: [{ email: "riley@example.test", name: "Riley Recipient" }] },
    database,
  );

  await replaceDraftEnvelopeFields(
    owner,
    envelopeId,
    {
      fields: [
        {
          height: 0.05,
          page: 1,
          required: true,
          signerId: saved.signers[0]!.id,
          type: "signature",
          width: 0.2,
          x: 0.1,
          y: 0.1,
        },
      ],
    },
    database,
  );

  return saveEnvelopeAsTemplate(
    owner,
    envelopeId,
    { name: "NDA", roleNames: ["Client"], sharedWithTeams },
    { database, storageService },
  );
}

const people = {
  signers: [{ email: "client@example.test", name: "Client Person" }],
  title: "NDA for Client",
};

function assertTemplateError(statusCode: number) {
  return (error: unknown): true => {
    assert.ok(error instanceof TemplateError, String(error));
    assert.equal(error.statusCode, statusCode);

    return true;
  };
}

test("a private template stays its owner's, even on a team", async () => {
  const owner = await createUser();
  const teammate = await createUser();
  const admin = await createUser("admin");

  await createTeam(owner, teammate);
  const template = await saveTemplate(owner, false);

  assert.deepEqual(await listTemplatesForUser(teammate, database), []);
  assert.deepEqual(await listTemplatesForUser(admin, database), []);
  assert.equal(
    await getUseTemplateDataForUser(teammate, template.id, database),
    null,
  );
  await assert.rejects(
    createDraftFromTemplate(teammate, template.id, people, {
      database,
      storageService,
    }),
    assertTemplateError(404),
  );
});

test("a shared template is seen and used by teammates, and the draft is theirs", async () => {
  const owner = await createUser();
  const teammate = await createUser();
  const stranger = await createUser();

  await createTeam(owner, teammate);
  const template = await saveTemplate(owner, true);

  const listed = await listTemplatesForUser(teammate, database);

  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.sharedWithTeams, true);
  assert.equal(listed[0]!.owner?.email, `${owner}@example.test`);
  assert.equal((await listTemplatesForUser(owner, database))[0]!.owner, null);

  const draft = await createDraftFromTemplate(teammate, template.id, people, {
    database,
    storageService,
  });
  const madeBy = await database.query<{ userId: string }>(
    `select user_id as "userId" from envelopes where id = $1`,
    [draft.envelopeId],
  );

  assert.equal(madeBy.rows[0]!.userId, teammate);
  assert.equal(draft.template.ownerUserId, owner);

  // Not on a team with the owner: nothing to see.
  assert.deepEqual(await listTemplatesForUser(stranger, database), []);
  assert.equal(
    await getUseTemplateDataForUser(stranger, template.id, database),
    null,
  );
});

test("only the owner shares, stops sharing or deletes; a teammate cannot", async () => {
  const owner = await createUser();
  const teammate = await createUser();

  await createTeam(owner, teammate);
  const template = await saveTemplate(owner, true);
  const options = { database, storageService };

  await assert.rejects(
    deleteTemplate(teammate, template.id, options),
    assertTemplateError(404),
  );
  await assert.rejects(
    setTemplateSharing(
      teammate,
      template.id,
      { sharedWithTeams: false },
      database,
    ),
    assertTemplateError(404),
  );

  // Asking for what it already is changes nothing.
  assert.equal(
    await setTemplateSharing(
      owner,
      template.id,
      { sharedWithTeams: true },
      database,
    ),
    null,
  );

  const unshared = await setTemplateSharing(
    owner,
    template.id,
    { sharedWithTeams: false },
    database,
  );

  assert.equal(unshared?.sharedWithTeams, false);
  assert.deepEqual(await listTemplatesForUser(teammate, database), []);
});

test("leaving the team ends access to its shared templates", async () => {
  const owner = await createUser();
  const teammate = await createUser();
  const teamId = await createTeam(owner, teammate);
  const template = await saveTemplate(owner, true);

  assert.ok(await getUseTemplateDataForUser(teammate, template.id, database));

  await database.query(
    `delete from team_members where team_id = $1 and user_id = $2`,
    [teamId, teammate],
  );

  assert.equal(
    await getUseTemplateDataForUser(teammate, template.id, database),
    null,
  );
});

test("an administrator sees and may delete a shared template, never a private one", async () => {
  const owner = await createUser();
  const admin = await createUser("admin");
  const shared = await saveTemplate(owner, true);
  const kept = await saveTemplate(owner, false);
  const options = { database, storageService };

  // Other owners' shared templates may be listed too; this owner's private
  // one never is.
  const listed = (await listTemplatesForUser(admin, database)).map(
    (item) => item.id,
  );

  assert.ok(listed.includes(shared.id));
  assert.ok(!listed.includes(kept.id));
  await assert.rejects(
    deleteTemplate(admin, kept.id, options),
    assertTemplateError(404),
  );

  const deleted = await deleteTemplate(admin, shared.id, options);

  assert.equal(deleted.ownerUserId, owner);
  assert.deepEqual(
    (await listTemplatesForUser(owner, database)).map((item) => item.id),
    [kept.id],
  );
});

test("closing the account hands shared templates to an administrator and removes private ones", async () => {
  const owner = await createUser();

  await createUser("admin");
  const shared = await saveTemplate(owner, true);
  const priv = await saveTemplate(owner, false);
  const sharedKey = (
    await database.query<{ key: string }>(
      `select source_pdf_key as key from templates where id = $1`,
      [shared.id],
    )
  ).rows[0]!.key;

  await database.query(
    `
      insert into account_closure_requests
        (user_id, requested_at, export_expires_at, purge_after_at, updated_at)
      values ($1, 1, 1, 1, 1)
    `,
    [owner],
  );

  const summary = await runRetentionSweep({ database, storageService });

  assert.ok(!summary.accountPurgeFailures.includes(owner));

  const remaining = await database.query<{ id: string; role: string }>(
    `
      select t.id, u.role
      from templates t join public."user" u on u.id = t.user_id
      where t.id = any($1)
    `,
    [[shared.id, priv.id]],
  );

  assert.deepEqual(
    remaining.rows.map((row) => [row.id, row.role]),
    [[shared.id, "admin"]],
  );
  assert.equal((await storageService.headObject(sharedKey)).exists, true);
});

test("shared templates go to another administrator when the one chosen no longer is one", async () => {
  const owner = await createUser();
  // Chosen first, but no longer an administrator by the time of the move.
  const formerAdmin = await createUser();
  const admin = await createUser("admin");
  const shared = await saveTemplate(owner, true);
  const priv = await saveTemplate(owner, false);
  const chosen: string[] = [];

  await handOverSharedTemplates(owner, database, async () => {
    const keeper = chosen.length === 0 ? formerAdmin : admin;

    chosen.push(keeper);

    return keeper;
  });

  assert.deepEqual(chosen, [formerAdmin, admin]);

  const owners = await database.query<{ id: string; userId: string }>(
    `select id, user_id as "userId" from templates where id = any($1)`,
    [[shared.id, priv.id]],
  );

  assert.deepEqual(
    Object.fromEntries(owners.rows.map((row) => [row.id, row.userId])),
    { [priv.id]: owner, [shared.id]: admin },
  );
});
