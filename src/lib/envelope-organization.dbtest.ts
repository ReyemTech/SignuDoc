import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import {
  createPersonalEnvelopeFolder,
  createPersonalEnvelopeTag,
  deletePersonalEnvelopeFolder,
  deletePersonalEnvelopeTag,
  EnvelopeOrganizationError,
  getEnvelopeOrganizationForEnvelopes,
  listEnvelopeOrganizationForUser,
  renamePersonalEnvelopeFolder,
  renamePersonalEnvelopeTag,
  setEnvelopeOrganization,
} from "./envelope-organization.ts";

let database: pg.Pool;
const users: string[] = [];
const teams: string[] = [];

before(async () => {
  database = await openTestDatabase();
});

after(async () => {
  if (database) {
    try {
      await database.query("delete from teams where id = any($1)", [teams]);
      await database.query('delete from public."user" where id = any($1)', [
        users,
      ]);
    } finally {
      await database.end();
    }
  }
});

async function createUser(role: "user" | "admin", name: string) {
  const id = randomUUID();
  users.push(id);
  await database.query(
    'insert into public."user" (id, name, email, role) values ($1, $2, $3, $4)',
    [id, name, `${id}@example.test`, role],
  );
  return id;
}

async function createEnvelope(userId: string, status: "draft" | "sent") {
  const id = randomUUID();
  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at
      ) values ($1, $2, 'Lease', $3, $4, 'doc.pdf', 4, 1, $5, $6)
    `,
    [
      id,
      userId,
      status,
      `users/${userId}/envelopes/${id}/source.pdf`,
      "a".repeat(64),
      status === "sent" ? 1_800_000_000 : null,
    ],
  );
  return id;
}

function statusCode(expected: number) {
  return (error: unknown) =>
    error instanceof EnvelopeOrganizationError && error.statusCode === expected;
}

function organizationFor(viewerId: string, envelopeId: string) {
  return getEnvelopeOrganizationForEnvelopes(viewerId, [envelopeId], database);
}

async function createOrganization(
  userId: string,
  name: string,
  envelopeId: string,
) {
  const folder = await createPersonalEnvelopeFolder(
    userId,
    { kind: "folder", name: `${name} folder` },
    database,
  );
  const tag = await createPersonalEnvelopeTag(
    userId,
    { kind: "tag", name: `${name} tag` },
    database,
  );
  const assignment = { folderId: folder.id, tagIds: [tag.id] };
  await setEnvelopeOrganization(userId, envelopeId, assignment, database);
  return { assignment, folder, tag };
}

/** Every case starts with three independent viewers and checks a stale assignment. */
async function sharedEnvelope() {
  const senderId = await createUser("user", "Sender");
  const teammateId = await createUser("user", "Teammate");
  const adminId = await createUser("admin", "Admin");
  const teamId = randomUUID();
  teams.push(teamId);
  await database.query(
    "insert into teams (id, name, created_at, updated_at) values ($1, $1, 0, 0)",
    [teamId],
  );
  await database.query(
    "insert into team_members (team_id, user_id, added_at) values ($1, $2, 0), ($1, $3, 0)",
    [teamId, senderId, teammateId],
  );

  const envelopeId = await createEnvelope(senderId, "sent");
  const sender = await createOrganization(senderId, "Sender", envelopeId);
  const teammate = await createOrganization(teammateId, "Teammate", envelopeId);
  const admin = await createOrganization(adminId, "Admin", envelopeId);

  await database.query(
    "delete from team_members where team_id = $1 and user_id = $2",
    [teamId, teammateId],
  );
  const assignment = await database.query(
    "select 1 from personal_envelope_folder_assignments where user_id = $1 and envelope_id = $2",
    [teammateId, envelopeId],
  );
  assert.equal(assignment.rowCount, 1);
  assert.equal(
    (await organizationFor(teammateId, envelopeId)).has(envelopeId),
    false,
  );
  await assert.rejects(
    setEnvelopeOrganization(
      teammateId,
      envelopeId,
      { folderId: null, tagIds: [] },
      database,
    ),
    statusCode(404),
  );
  await database.query(
    "insert into team_members (team_id, user_id, added_at) values ($1, $2, 0)",
    [teamId, teammateId],
  );

  for (const [viewerId, expected] of [
    [senderId, sender],
    [teammateId, teammate],
    [adminId, admin],
  ] as const) {
    assert.deepEqual(
      (await organizationFor(viewerId, envelopeId)).get(envelopeId),
      {
        folder: expected.folder,
        tags: [expected.tag],
      },
    );
  }

  return { admin, adminId, envelopeId, sender, senderId, teammate, teammateId };
}

test("personal folders and tags are isolated between users", async () => {
  const { sender, senderId, teammate, teammateId } = await sharedEnvelope();
  assert.deepEqual(
    await listEnvelopeOrganizationForUser(teammateId, database),
    {
      folders: [teammate.folder],
      tags: [teammate.tag],
    },
  );
  await assert.rejects(
    renamePersonalEnvelopeFolder(
      teammateId,
      sender.folder.id,
      { name: "Stolen" },
      database,
    ),
    statusCode(404),
  );
  await assert.rejects(
    renamePersonalEnvelopeTag(
      teammateId,
      sender.tag.id,
      { name: "Stolen" },
      database,
    ),
    statusCode(404),
  );
  await assert.rejects(
    deletePersonalEnvelopeFolder(teammateId, sender.folder.id, database),
    statusCode(404),
  );
  await assert.rejects(
    deletePersonalEnvelopeTag(teammateId, sender.tag.id, database),
    statusCode(404),
  );
  assert.deepEqual(await listEnvelopeOrganizationForUser(senderId, database), {
    folders: [sender.folder],
    tags: [sender.tag],
  });
});

test("viewers can independently organize a sent envelope visible through their team", async () => {
  const { admin, adminId, envelopeId, sender, senderId, teammate, teammateId } =
    await sharedEnvelope();
  const newFolder = await renamePersonalEnvelopeFolder(
    teammateId,
    teammate.folder.id,
    { name: " Review " },
    database,
  );
  const newTag = await renamePersonalEnvelopeTag(
    teammateId,
    teammate.tag.id,
    { name: " Under review " },
    database,
  );
  const priority = await createPersonalEnvelopeTag(
    teammateId,
    { kind: "tag", name: "Priority" },
    database,
  );
  await setEnvelopeOrganization(
    teammateId,
    envelopeId,
    { folderId: newFolder.id, tagIds: [newTag.id, priority.id] },
    database,
  );
  assert.deepEqual(
    (await organizationFor(teammateId, envelopeId)).get(envelopeId),
    {
      folder: { id: teammate.folder.id, name: "Review" },
      tags: [priority, { id: teammate.tag.id, name: "Under review" }],
    },
  );

  await setEnvelopeOrganization(
    teammateId,
    envelopeId,
    { folderId: null, tagIds: [priority.id] },
    database,
  );
  assert.deepEqual(
    (await organizationFor(teammateId, envelopeId)).get(envelopeId),
    {
      folder: null,
      tags: [priority],
    },
  );
  assert.deepEqual(
    (await organizationFor(senderId, envelopeId)).get(envelopeId),
    {
      folder: sender.folder,
      tags: [sender.tag],
    },
  );
  assert.deepEqual(
    (await organizationFor(adminId, envelopeId)).get(envelopeId),
    {
      folder: admin.folder,
      tags: [admin.tag],
    },
  );
});

test("organization changes reject another user's draft and foreign folder or tag IDs", async () => {
  const { admin, adminId, envelopeId, sender, senderId, teammate, teammateId } =
    await sharedEnvelope();
  const draftId = await createEnvelope(senderId, "draft");
  for (const viewerId of [teammateId, adminId]) {
    assert.equal(
      (await organizationFor(viewerId, draftId)).has(draftId),
      false,
    );
    await assert.rejects(
      setEnvelopeOrganization(
        viewerId,
        draftId,
        { folderId: null, tagIds: [] },
        database,
      ),
      statusCode(404),
    );
  }
  await setEnvelopeOrganization(senderId, draftId, sender.assignment, database);
  assert.deepEqual((await organizationFor(senderId, draftId)).get(draftId), {
    folder: sender.folder,
    tags: [sender.tag],
  });

  const otherEnvelopeId = await createEnvelope(senderId, "sent");
  for (const [table, labelColumn, labelId] of [
    ["personal_envelope_folder_assignments", "folder_id", sender.folder.id],
    ["personal_envelope_tag_assignments", "tag_id", sender.tag.id],
  ]) {
    await assert.rejects(
      database.query(
        `insert into ${table} (user_id, envelope_id, ${labelColumn}) values ($1, $2, $3)`,
        [teammateId, otherEnvelopeId, labelId],
      ),
      { code: "23503" },
    );
  }

  await assert.rejects(
    setEnvelopeOrganization(
      teammateId,
      envelopeId,
      { folderId: sender.folder.id, tagIds: [] },
      database,
    ),
    statusCode(404),
  );
  await assert.rejects(
    setEnvelopeOrganization(
      teammateId,
      envelopeId,
      { folderId: null, tagIds: [teammate.tag.id, admin.tag.id] },
      database,
    ),
    statusCode(404),
  );
  const visible = await getEnvelopeOrganizationForEnvelopes(
    teammateId,
    [envelopeId, draftId, otherEnvelopeId, randomUUID()],
    database,
  );
  assert.equal(visible.size, 2);
  assert.deepEqual(visible.get(envelopeId), {
    folder: teammate.folder,
    tags: [teammate.tag],
  });
  assert.deepEqual(visible.get(otherEnvelopeId), { folder: null, tags: [] });
});

test("deleting folders and tags detaches assignments without deleting envelopes", async () => {
  const { envelopeId, sender, senderId, teammate, teammateId } =
    await sharedEnvelope();
  await deletePersonalEnvelopeFolder(teammateId, teammate.folder.id, database);
  assert.deepEqual(
    (await organizationFor(teammateId, envelopeId)).get(envelopeId),
    {
      folder: null,
      tags: [teammate.tag],
    },
  );
  await deletePersonalEnvelopeTag(teammateId, teammate.tag.id, database);
  assert.deepEqual(
    (await organizationFor(teammateId, envelopeId)).get(envelopeId),
    {
      folder: null,
      tags: [],
    },
  );
  assert.deepEqual(
    (await organizationFor(senderId, envelopeId)).get(envelopeId),
    {
      folder: sender.folder,
      tags: [sender.tag],
    },
  );
});

test("deleting an envelope removes assignments and deleting a viewer removes only their private labels", async () => {
  const { admin, adminId, envelopeId, sender, senderId, teammateId } =
    await sharedEnvelope();
  await database.query('delete from public."user" where id = $1', [teammateId]);
  assert.deepEqual(
    await listEnvelopeOrganizationForUser(teammateId, database),
    {
      folders: [],
      tags: [],
    },
  );
  for (const table of [
    "personal_envelope_folder_assignments",
    "personal_envelope_tag_assignments",
  ]) {
    const remaining = await database.query(
      `select user_id from ${table} where envelope_id = $1 order by user_id`,
      [envelopeId],
    );
    assert.deepEqual(
      remaining.rows.map((row) => row.user_id),
      [adminId, senderId].sort(),
    );
  }
  assert.deepEqual(
    (await organizationFor(adminId, envelopeId)).get(envelopeId),
    {
      folder: admin.folder,
      tags: [admin.tag],
    },
  );
  await database.query("delete from envelopes where id = $1", [envelopeId]);
  for (const table of [
    "personal_envelope_folder_assignments",
    "personal_envelope_tag_assignments",
  ]) {
    assert.equal(
      (
        await database.query(`select 1 from ${table} where envelope_id = $1`, [
          envelopeId,
        ])
      ).rowCount,
      0,
    );
  }
  assert.deepEqual(await listEnvelopeOrganizationForUser(senderId, database), {
    folders: [sender.folder],
    tags: [sender.tag],
  });
});

test("folder and tag names are unique case-insensitively per user and collection limits are enforced", async () => {
  const { senderId, teammateId } = await sharedEnvelope();
  for (const { create, kind, rename, table } of [
    {
      create: createPersonalEnvelopeFolder,
      kind: "folder",
      rename: renamePersonalEnvelopeFolder,
      table: "personal_envelope_folders",
    },
    {
      create: createPersonalEnvelopeTag,
      kind: "tag",
      rename: renamePersonalEnvelopeTag,
      table: "personal_envelope_tags",
    },
  ]) {
    const name = `Sender ${kind}`;
    await create(teammateId, { kind, name }, database);
    await assert.rejects(
      create(senderId, { kind, name: ` ${name.toUpperCase()} ` }, database),
      statusCode(409),
    );
    const other = await create(senderId, { kind, name: "Other" }, database);
    await assert.rejects(
      rename(senderId, other.id, { name: name.toUpperCase() }, database),
      statusCode(409),
    );
    await database.query(
      `
        insert into ${table} (user_id, id, name)
        select $1, gen_random_uuid()::text, 'Existing ' || count
        from generate_series(1, 97) count
      `,
      [senderId],
    );
    const finalCreations = await Promise.allSettled([
      create(senderId, { kind, name: "Final A" }, database),
      create(senderId, { kind, name: "Final B" }, database),
    ]);
    assert.equal(
      finalCreations.filter(({ status }) => status === "fulfilled").length,
      1,
    );
    const rejected = finalCreations.find(({ status }) => status === "rejected");
    assert.ok(rejected?.status === "rejected");
    assert.ok(statusCode(409)(rejected.reason));
    await assert.rejects(
      create(senderId, { kind, name: "Over capacity" }, database),
      statusCode(409),
    );
    const choices = await listEnvelopeOrganizationForUser(senderId, database);
    assert.equal(
      (kind === "folder" ? choices.folders : choices.tags).length,
      100,
    );
  }
});
