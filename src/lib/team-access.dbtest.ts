import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type pg from "pg";

import { AuditExportError, exportEnvelopeAuditCsv } from "./audit-export.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { DownloadAccessError, getSenderEnvelopeDownload } from "./downloads.ts";
import { resolveEnvelopeViewerAccess } from "./envelope-access.ts";
import { scheduleEnvelopeDeletion } from "./envelope-deletion.ts";
import {
  createPersonalEnvelopeFolder,
  createPersonalEnvelopeTag,
  setEnvelopeOrganization,
} from "./envelope-organization.ts";
import {
  changeEnvelopeDeadline,
  changeEnvelopeReminders,
  copyEnvelopeToDraft,
  correctSentEnvelopeSigner,
  deleteDraftEnvelope,
  EnvelopeDocumentAccessError,
  EnvelopeMutationError,
  getDraftEnvelopeDocumentForUser,
  getDraftSignerStepDataForUser,
  getPrepareEnvelopeDataForUser,
  getReviewEnvelopeDataForUser,
  listAllEnvelopesForAdmin,
  listEnvelopesForUser,
  listTeamEnvelopesForUser,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
  voidSentEnvelope,
} from "./envelopes.ts";
import type { EnvelopeListFilters } from "./schemas/envelope.ts";
import type { EnvelopeStatus } from "./types/domain.ts";
import { ReminderMutationError, sendManualEnvelopeNudge } from "./reminders.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  listTeamsForUser,
  removeTeamMember,
  TeamError,
  updateTeam,
} from "./teams.ts";
import { saveEnvelopeAsTemplate, TemplateError } from "./templates.ts";

// Who can see and who can change an envelope once teams exist, against a
// real Postgres. The sender sees and changes their own. Someone on a team
// with them, and an administrator, see a sent envelope but change nothing,
// and nobody but the sender sees a draft. Run with `npm run test:db`.

process.env.APP_URL ??= "https://sign.example.test";

const DAY = 24 * 60 * 60;

let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const createdUsers: string[] = [];
const createdTeams: string[] = [];

type Account = { email: string; id: string };

let owner: Account;
let teammate: Account;
let outsider: Account;
// On a team of their own, which is not the sender's.
let otherTeam: Account;
let admin: Account;
let teamId: string;
// A word only these envelopes have in their titles, so the lists can be
// narrowed to them whatever else the shared test database holds.
const marker = `team${randomUUID().slice(0, 8)}`;
const envelopes: { completed: string; draft: string; sent: string } = {
  completed: "",
  draft: "",
  sent: "",
};
let sentSignerId: string;

async function createAccount(role: "admin" | "user"): Promise<Account> {
  const id = randomUUID();
  const email = `${id}@example.test`;

  createdUsers.push(id);
  await database.query(
    `
      insert into public."user" (id, name, email, "emailVerified", role)
      values ($1, $2, $3, true, $4)
    `,
    [id, `Person ${id.slice(0, 6)}`, email, role],
  );

  return { email, id };
}

async function createEnvelope(
  ownerId: string,
  status: EnvelopeStatus,
  options: { title?: string; createdAt?: number } = {},
): Promise<{ envelopeId: string; signerId: string }> {
  const envelopeId = randomUUID();
  const signerId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const sourcePdfKey = `test/${envelopeId}.pdf`;
  const signedPdfKey = `test/${envelopeId}-signed.pdf`;

  await storageService.putObject({
    body: new Uint8Array([37, 80, 68, 70]),
    contentType: "application/pdf",
    key: sourcePdfKey,
  });

  if (status === "completed") {
    await storageService.putObject({
      body: new Uint8Array([37, 80, 68, 70, 45]),
      contentType: "application/pdf",
      key: signedPdfKey,
    });
  }

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at,
        expires_at, completed_at, signed_pdf_key, created_at, updated_at
      ) values (
        $1, $2, $3, $4, $5, 'contract.pdf', 4, 1, $6, $7, $8, $9, $10, $11, $11
      )
    `,
    [
      envelopeId,
      ownerId,
      options.title ?? `Contract ${marker} ${status}`,
      status,
      sourcePdfKey,
      "a".repeat(64),
      status === "draft" ? null : now,
      status === "sent" ? now + 30 * DAY : null,
      status === "completed" ? now : null,
      status === "completed" ? signedPdfKey : null,
      // Ahead of anything else in the shared database, so these come first.
      options.createdAt ?? now + 365 * DAY,
    ],
  );
  await database.query(
    `
      insert into signers (
        id, envelope_id, name, email, sign_order, status, signed_at
      ) values ($1, $2, 'Riley Recipient', $3, 1, $4, $5)
    `,
    [
      signerId,
      envelopeId,
      `${signerId}@example.test`,
      status === "completed"
        ? "signed"
        : status === "sent"
          ? "notified"
          : "pending",
      status === "completed" ? now : null,
    ],
  );

  return { envelopeId, signerId };
}

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-teams-"));
  Object.assign(process.env, {
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    EMAIL_DRIVER: "capture",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: workDir,
  });
  storageService = createStorageService();

  owner = await createAccount("user");
  teammate = await createAccount("user");
  outsider = await createAccount("user");
  otherTeam = await createAccount("user");
  admin = await createAccount("admin");

  envelopes.draft = (await createEnvelope(owner.id, "draft")).envelopeId;

  const sent = await createEnvelope(owner.id, "sent");

  envelopes.sent = sent.envelopeId;
  sentSignerId = sent.signerId;
  envelopes.completed = (
    await createEnvelope(owner.id, "completed")
  ).envelopeId;

  const actor = { email: admin.email, userId: admin.id };
  const team = await createTeam(actor, { name: `Sales ${marker}` }, database);

  teamId = team.id;
  createdTeams.push(teamId);
  await addTeamMember(actor, teamId, { email: owner.email }, database);
  await addTeamMember(actor, teamId, { email: teammate.email }, database);

  const support = await createTeam(
    actor,
    { name: `Support ${marker}` },
    database,
  );

  createdTeams.push(support.id);
  await addTeamMember(actor, support.id, { email: otherTeam.email }, database);
});

after(async () => {
  await database.query(`delete from teams where id = any($1)`, [createdTeams]);
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(workDir, { force: true, recursive: true });
});

const lists = {
  all: listAllEnvelopesForAdmin,
  mine: listEnvelopesForUser,
  team: listTeamEnvelopesForUser,
};

async function listed(
  viewer: Account,
  list: keyof typeof lists,
  filters: Partial<EnvelopeListFilters> = {},
) {
  const items = await lists[list](
    viewer.id,
    { limit: 100, search: marker, ...filters },
    database,
  );

  return items.envelopes.map((item) => item.id).sort();
}

function sorted(...ids: string[]) {
  return [...ids].sort();
}

/** The account whose envelope a route acts on, as the routes decide it. */
async function actingAs(viewer: Account, envelopeId: string) {
  const access = await resolveEnvelopeViewerAccess(
    viewer.id,
    envelopeId,
    database,
  );

  return access?.ownerUserId ?? viewer.id;
}

const refusedAsNotFound = (error: unknown) =>
  (error instanceof EnvelopeMutationError ||
    error instanceof EnvelopeDocumentAccessError ||
    error instanceof DownloadAccessError ||
    error instanceof AuditExportError ||
    error instanceof ReminderMutationError ||
    error instanceof TemplateError) &&
  error.statusCode === 404;

test("the team list shows teammates' sent envelopes, never their drafts", async () => {
  const all = sorted(envelopes.draft, envelopes.sent, envelopes.completed);
  const sent = sorted(envelopes.sent, envelopes.completed);

  assert.deepEqual(await listed(owner, "mine"), all);
  assert.deepEqual(await listed(owner, "team"), all);
  assert.deepEqual(await listed(teammate, "mine"), []);
  assert.deepEqual(await listed(teammate, "team"), sent);
  assert.deepEqual(await listed(outsider, "team"), []);
  assert.deepEqual(await listed(otherTeam, "team"), []);
  // An administrator who is on no team sees them in everyone's list.
  assert.deepEqual(await listed(admin, "team"), []);
  assert.deepEqual(await listed(admin, "all"), sent);

  const { envelopes: items } = await listTeamEnvelopesForUser(
    teammate.id,
    { search: marker },
    database,
  );

  // Each card names its sender, who can be searched for too.
  assert.ok(items.every((item) => item.senderLabel?.includes(owner.email)));
  assert.ok(items.every((item) => item.searchableEmails.includes(owner.email)));

  const bySender = await listTeamEnvelopesForUser(
    teammate.id,
    { limit: 100, search: owner.email },
    database,
  );

  assert.deepEqual(bySender.envelopes.map((item) => item.id).sort(), sent);
});

test("a teammate and an administrator see a sent envelope as someone else's", async () => {
  assert.equal(
    (await resolveEnvelopeViewerAccess(owner.id, envelopes.draft, database))
      ?.viewerIsOwner,
    true,
  );

  for (const viewer of [teammate, admin]) {
    for (const envelopeId of [envelopes.sent, envelopes.completed]) {
      const access = await resolveEnvelopeViewerAccess(
        viewer.id,
        envelopeId,
        database,
      );

      assert.equal(access?.ownerUserId, owner.id);
      assert.equal(access?.viewerIsOwner, false);
      // Only an administrator may keep a thumbnail drawn for someone
      // else's envelope.
      assert.equal(access?.viewerIsAdmin, viewer === admin);
    }

    assert.equal(
      await resolveEnvelopeViewerAccess(viewer.id, envelopes.draft, database),
      null,
    );
  }

  for (const viewer of [outsider, otherTeam]) {
    for (const envelopeId of Object.values(envelopes)) {
      assert.equal(
        await resolveEnvelopeViewerAccess(viewer.id, envelopeId, database),
        null,
      );
    }
  }
});

test("finished files and the audit trail follow the same rule", async () => {
  for (const viewer of [owner, teammate, admin]) {
    const download = await getSenderEnvelopeDownload(
      await actingAs(viewer, envelopes.completed),
      envelopes.completed,
      "signed",
      { database },
    );

    assert.equal(download.envelopeId, envelopes.completed);

    const csv = await exportEnvelopeAuditCsv(
      await actingAs(viewer, envelopes.sent),
      envelopes.sent,
      database,
    );

    assert.ok(csv.fileName.length > 0);
  }

  for (const viewer of [outsider, otherTeam]) {
    await assert.rejects(
      getSenderEnvelopeDownload(
        await actingAs(viewer, envelopes.completed),
        envelopes.completed,
        "signed",
        { database },
      ),
      refusedAsNotFound,
    );
    await assert.rejects(
      exportEnvelopeAuditCsv(
        await actingAs(viewer, envelopes.sent),
        envelopes.sent,
        database,
      ),
      refusedAsNotFound,
    );
  }

  await assert.rejects(
    exportEnvelopeAuditCsv(
      await actingAs(teammate, envelopes.draft),
      envelopes.draft,
      database,
    ),
    refusedAsNotFound,
  );
});

test("nobody but the sender changes an envelope", async () => {
  for (const viewer of [teammate, admin, outsider]) {
    const sender = { senderEmail: viewer.email, senderName: "Someone" };

    await assert.rejects(
      voidSentEnvelope(viewer.id, envelopes.sent, sender, { database }),
      refusedAsNotFound,
    );
    await assert.rejects(
      changeEnvelopeDeadline(
        viewer.id,
        envelopes.sent,
        { expiresInDays: 7, senderEmail: viewer.email },
        { database },
      ),
      refusedAsNotFound,
    );
    await assert.rejects(
      changeEnvelopeReminders(viewer.id, envelopes.sent, 3, { database }),
      refusedAsNotFound,
    );
    await assert.rejects(
      sendManualEnvelopeNudge(viewer.id, envelopes.sent, sender, { database }),
      refusedAsNotFound,
    );
    await assert.rejects(
      correctSentEnvelopeSigner(
        viewer.id,
        envelopes.sent,
        sentSignerId,
        { name: "Someone Else" },
        sender,
        { database },
      ),
      refusedAsNotFound,
    );
    await assert.rejects(
      copyEnvelopeToDraft(viewer.id, envelopes.sent, { database }),
      refusedAsNotFound,
    );
    await assert.rejects(
      saveEnvelopeAsTemplate(
        viewer.id,
        envelopes.sent,
        { name: "Mine now" },
        { database },
      ),
      refusedAsNotFound,
    );
    await assert.rejects(
      getDraftEnvelopeDocumentForUser(viewer.id, envelopes.sent, { database }),
      refusedAsNotFound,
    );
    await assert.rejects(
      replaceDraftEnvelopeSigners(
        viewer.id,
        envelopes.draft,
        { signers: [{ email: "x@example.test", name: "X" }] },
        database,
      ),
      refusedAsNotFound,
    );
    await assert.rejects(
      sendDraftEnvelope(viewer.id, envelopes.draft, sender, { database }),
      refusedAsNotFound,
    );
    await assert.rejects(
      deleteDraftEnvelope(viewer.id, envelopes.draft, { database }),
      refusedAsNotFound,
    );
    assert.equal(
      await getDraftSignerStepDataForUser(viewer.id, envelopes.draft, database),
      null,
    );
    assert.equal(
      await getPrepareEnvelopeDataForUser(viewer.id, envelopes.draft, {
        database,
      }),
      null,
    );
    assert.equal(
      await getReviewEnvelopeDataForUser(viewer.id, envelopes.draft, database),
      null,
    );
  }

  // Only the sender or an administrator may ask for a finished envelope to
  // be deleted (envelope-deletion.ts); seeing it through a team is not
  // enough.
  await assert.rejects(
    scheduleEnvelopeDeletion(
      envelopes.completed,
      { actor: { email: teammate.email, userId: teammate.id } },
      { database },
    ),
    refusedAsNotFound,
  );

  const state = await database.query<{ id: string; status: string }>(
    `select id, status from envelopes where id = any($1)`,
    [[envelopes.draft, envelopes.sent, envelopes.completed]],
  );

  assert.deepEqual(
    Object.fromEntries(state.rows.map((row) => [row.id, row.status])),
    {
      [envelopes.completed]: "completed",
      [envelopes.draft]: "draft",
      [envelopes.sent]: "sent",
    },
  );

  const signer = await database.query<{ name: string; status: string }>(
    `select name, status from signers where id = $1`,
    [sentSignerId],
  );

  assert.deepEqual(signer.rows[0], {
    name: "Riley Recipient",
    status: "notified",
  });
});

test("only an administrator changes teams, and every change is in the install's audit trail", async () => {
  await assert.rejects(
    createTeam(
      { email: owner.email, userId: owner.id },
      { name: `Rogue ${marker}` },
      database,
    ),
    (error: unknown) => error instanceof TeamError && error.statusCode === 403,
  );
  await assert.rejects(
    createTeam(
      { email: admin.email, userId: admin.id },
      { name: `sales ${marker}` },
      database,
    ),
    (error: unknown) => error instanceof TeamError && error.statusCode === 409,
  );

  const actor = { email: admin.email, userId: admin.id };
  const second = await createTeam(actor, { name: `Legal ${marker}` }, database);

  createdTeams.push(second.id);
  await updateTeam(
    actor,
    second.id,
    { name: `Legal team ${marker}` },
    database,
  );
  await addTeamMember(actor, second.id, { email: outsider.email }, database);
  assert.deepEqual(
    (await listTeamsForUser(outsider.id, database)).map((team) => team.id),
    [second.id],
  );
  await removeTeamMember(actor, second.id, outsider.id, database);
  await deleteTeam(actor, second.id, database);

  const events = await database.query<{ event: string }>(
    `
      select event from system_audit_events
      where metadata->>'teamId' = $1
      order by sequence
    `,
    [second.id],
  );

  assert.deepEqual(
    events.rows.map((row) => row.event),
    [
      "team_created",
      "team_updated",
      "team_member_added",
      "team_member_removed",
      "team_deleted",
    ],
  );
});

test("taking someone off the team takes away what they could see", async () => {
  const actor = { email: admin.email, userId: admin.id };

  await removeTeamMember(actor, teamId, teammate.id, database);

  try {
    assert.deepEqual(await listed(teammate, "team"), []);
    assert.equal(
      await resolveEnvelopeViewerAccess(teammate.id, envelopes.sent, database),
      null,
    );
  } finally {
    await addTeamMember(actor, teamId, { email: teammate.email }, database);
  }
});

// These fixtures catch missing archive predicates, incorrect cancellation/time
// checks, filtering after LIMIT, and archive predicates bypassing scope privacy.
async function scheduleForList(
  envelopeId: string,
  options: { overdue?: boolean; cancelled?: boolean } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  await database.query(
    `insert into scheduled_envelope_deletions (
      envelope_id, requested_by_user_id, requested_by_email, requested_at,
      delete_after, cancelled_at, cancel_notified_at
    ) values ($1, $2, $3, $4, $5, $6, NULL)`,
    [
      envelopeId,
      admin.id,
      admin.email,
      now - 2 * DAY,
      now + (options.overdue ? -DAY : DAY),
      options.cancelled ? now : null,
    ],
  );
}

test("dashboard default and status filters hide voided and actively scheduled envelopes", async () => {
  const search = randomUUID();
  const visible = await createEnvelope(owner.id, "completed", {
    title: search,
  });
  const voided = await createEnvelope(owner.id, "voided", { title: search });
  const scheduled = await createEnvelope(owner.id, "completed", {
    title: search,
  });
  const scheduledVoid = await createEnvelope(owner.id, "voided", {
    title: search,
  });
  await scheduleForList(scheduled.envelopeId);
  await scheduleForList(scheduledVoid.envelopeId);

  for (const [dashboardFilter, expected] of [
    ["all", [visible.envelopeId]],
    ["completed", [visible.envelopeId]],
    ["voided", [voided.envelopeId]],
    ["scheduled-deletion", [scheduled.envelopeId, scheduledVoid.envelopeId]],
  ] as const) {
    assert.deepEqual(
      await listed(owner, "mine", { search, dashboardFilter }),
      sorted(...expected),
    );
  }
  // Scheduled deletion owns its bucket even when a legacy caller supplies status.
  assert.deepEqual(
    await listed(owner, "mine", {
      search,
      status: "voided",
      dashboardFilter: "scheduled-deletion",
    }),
    sorted(scheduled.envelopeId, scheduledVoid.envelopeId),
  );
  // Existing API callers still see archived envelopes unless they opt in.
  assert.deepEqual(
    await listed(owner, "mine", { search }),
    sorted(
      visible.envelopeId,
      voided.envelopeId,
      scheduled.envelopeId,
      scheduledVoid.envelopeId,
    ),
  );
});

test("each dashboard status filter excludes active schedules and other statuses", async () => {
  const search = randomUUID();
  const visible = new Map<EnvelopeStatus, string>();
  for (const status of [
    "draft",
    "sent",
    "completed",
    "declined",
    "voided",
  ] as const) {
    const plain = await createEnvelope(owner.id, status, { title: search });
    visible.set(status, plain.envelopeId);
    const scheduled = await createEnvelope(owner.id, status, { title: search });
    await scheduleForList(scheduled.envelopeId);
  }
  for (const dashboardFilter of [
    "draft",
    "sent",
    "completed",
    "declined",
    "voided",
  ] as const) {
    assert.deepEqual(await listed(owner, "mine", { search, dashboardFilter }), [
      visible.get(dashboardFilter),
    ]);
  }
  assert.deepEqual(
    await listed(owner, "mine", { search, dashboardFilter: "all" }),
    sorted(
      visible.get("draft")!,
      visible.get("sent")!,
      visible.get("completed")!,
      visible.get("declined")!,
    ),
  );
});

test("scheduled deletion filter includes overdue active requests and excludes cancelled requests awaiting notice", async () => {
  const search = randomUUID();
  const future = await createEnvelope(owner.id, "completed", { title: search });
  const overdue = await createEnvelope(owner.id, "voided", { title: search });
  const cancelled = await createEnvelope(owner.id, "completed", {
    title: search,
  });
  await scheduleForList(future.envelopeId);
  await scheduleForList(overdue.envelopeId, { overdue: true });
  await scheduleForList(cancelled.envelopeId, { cancelled: true });
  assert.deepEqual(
    await listed(owner, "mine", {
      search,
      dashboardFilter: "scheduled-deletion",
    }),
    sorted(future.envelopeId, overdue.envelopeId),
  );
  assert.deepEqual(
    await listed(owner, "mine", { search, dashboardFilter: "all" }),
    [cancelled.envelopeId],
  );
});

test("dashboard filters are applied before pagination and search", async () => {
  const search = randomUUID();
  const base = Math.floor(Date.now() / 1000);
  await createEnvelope(owner.id, "voided", {
    title: search,
    createdAt: base + 6,
  });
  const first = await createEnvelope(owner.id, "completed", {
    title: search,
    createdAt: base + 5,
  });
  const hidden = await createEnvelope(owner.id, "completed", {
    title: search,
    createdAt: base + 4,
  });
  await scheduleForList(hidden.envelopeId);
  await createEnvelope(owner.id, "completed", {
    title: "Unrelated title",
    createdAt: base + 3,
  });
  const second = await createEnvelope(owner.id, "completed", {
    title: search,
    createdAt: base + 2,
  });
  const filters = { dashboardFilter: "all" as const, limit: 1, search };
  const page1 = await listEnvelopesForUser(
    owner.id,
    { ...filters, page: 1 },
    database,
  );
  const page2 = await listEnvelopesForUser(
    owner.id,
    { ...filters, page: 2 },
    database,
  );
  assert.deepEqual(
    page1.envelopes.map((item) => item.id),
    [first.envelopeId],
  );
  assert.equal(page1.hasMore, true);
  assert.deepEqual(
    page2.envelopes.map((item) => item.id),
    [second.envelopeId],
  );
  assert.equal(page2.hasMore, false);
  assert.equal(page1.hasAnyInScope, true);
  assert.equal(page2.hasAnyInScope, true);
  const page3 = await listEnvelopesForUser(
    owner.id,
    { ...filters, page: 3 },
    database,
  );
  assert.deepEqual(page3.envelopes, []);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.hasAnyInScope, true);
});

test("dashboard folder and tag filters apply before pagination in mine team and everyone scopes", async () => {
  const search = randomUUID();
  const base = Math.floor(Date.now() / 1000);
  const make = async (
    sender: Account,
    createdAt: number,
    status: EnvelopeStatus = "sent",
  ) =>
    (await createEnvelope(sender.id, status, { title: search, createdAt }))
      .envelopeId;

  const privateDraft = await make(teammate, base + 8, "draft");
  const unfiled = await make(owner, base + 7);
  const folderOnly = await make(owner, base + 6);
  const ownFirst = await make(owner, base + 5, "draft");
  const shared = await make(teammate, base + 4);
  const outsideTeam = await make(otherTeam, base + 3);
  const ownLast = await make(owner, base + 2);
  const roles = [
    [
      owner,
      "mine",
      [ownFirst, ownLast],
      [unfiled, folderOnly, ownFirst, ownLast],
    ],
    [
      owner,
      "team",
      [ownFirst, shared, ownLast],
      [unfiled, folderOnly, ownFirst, shared, ownLast],
    ],
    [
      admin,
      "all",
      [shared, outsideTeam],
      [unfiled, folderOnly, shared, outsideTeam, ownLast],
    ],
  ] as const;

  const [ownerFolder, ownerTag, adminFolder, adminTag] = await Promise.all([
    createPersonalEnvelopeFolder(
      owner.id,
      { kind: "folder", name: "Owner folder" },
      database,
    ),
    createPersonalEnvelopeTag(
      owner.id,
      { kind: "tag", name: "Owner tag" },
      database,
    ),
    createPersonalEnvelopeFolder(
      admin.id,
      { kind: "folder", name: "Admin folder" },
      database,
    ),
    createPersonalEnvelopeTag(
      admin.id,
      { kind: "tag", name: "Admin tag" },
      database,
    ),
  ]);

  for (const envelopeId of [ownFirst, shared, ownLast]) {
    await setEnvelopeOrganization(
      owner.id,
      envelopeId,
      { folderId: ownerFolder.id, tagIds: [ownerTag.id] },
      database,
    );
  }
  await setEnvelopeOrganization(
    owner.id,
    folderOnly,
    { folderId: ownerFolder.id, tagIds: [] },
    database,
  );
  await setEnvelopeOrganization(
    owner.id,
    unfiled,
    { folderId: null, tagIds: [ownerTag.id] },
    database,
  );
  for (const envelopeId of [shared, outsideTeam]) {
    await setEnvelopeOrganization(
      admin.id,
      envelopeId,
      { folderId: adminFolder.id, tagIds: [adminTag.id] },
      database,
    );
  }
  // Stale private assignments must not make someone else's draft visible.
  for (const [viewer, folder, tag] of [
    [owner, ownerFolder, ownerTag],
    [admin, adminFolder, adminTag],
  ] as const) {
    await database.query(
      `insert into personal_envelope_folder_assignments (user_id, folder_id, envelope_id) values ($1, $2, $3)`,
      [viewer.id, folder.id, privateDraft],
    );
    await database.query(
      `insert into personal_envelope_tag_assignments (user_id, tag_id, envelope_id) values ($1, $2, $3)`,
      [viewer.id, tag.id, privateDraft],
    );
  }

  const dashboardFilter = "all";
  for (const [viewer, scope, expected, unfiltered] of roles) {
    const [folder, tag, foreignFolder, foreignTag] =
      viewer === owner
        ? [ownerFolder, ownerTag, adminFolder, adminTag]
        : [adminFolder, adminTag, ownerFolder, ownerTag];
    const list = lists[scope];
    const filters = {
      dashboardFilter,
      search,
      folderId: folder.id,
      tagId: tag.id,
      limit: 1,
    } as const;
    for (const [index, envelopeId] of expected.entries()) {
      const result = await list(
        viewer.id,
        { ...filters, page: index + 1 },
        database,
      );
      assert.deepEqual(
        result.envelopes.map((item) => item.id),
        [envelopeId],
        `${scope}, page ${index + 1}`,
      );
      assert.deepEqual(
        result.envelopes[0]?.organization,
        { folder, tags: [tag] },
        scope,
      );
      assert.equal(result.hasMore, index < expected.length - 1, scope);
    }
    const beyondLast = await list(
      viewer.id,
      { ...filters, page: expected.length + 1 },
      database,
    );
    assert.deepEqual(
      beyondLast,
      { envelopes: [], hasMore: false, hasAnyInScope: true },
      scope,
    );
    const all = await list(
      viewer.id,
      { dashboardFilter, search, limit: 20 },
      database,
    );
    assert.deepEqual(
      all.envelopes.map((item) => item.id),
      unfiltered,
      scope,
    );
    assert.deepEqual(
      all.envelopes.find((item) => item.id === unfiled)?.organization,
      {
        folder: null,
        tags: viewer === owner ? [ownerTag] : [],
      },
      scope,
    );
    const withoutFolder = await list(
      viewer.id,
      { dashboardFilter, search, folderId: "unfiled" },
      database,
    );
    assert.deepEqual(
      withoutFolder.envelopes.map((item) => item.id),
      scope === "all" ? [unfiled, folderOnly, ownLast] : [unfiled],
      scope,
    );
    for (const foreign of [
      { folderId: foreignFolder.id },
      { tagId: foreignTag.id },
    ]) {
      const result = await list(
        viewer.id,
        { dashboardFilter, search, ...foreign },
        database,
      );
      assert.deepEqual(result.envelopes, [], scope);
    }
  }
});

test("dashboard folder and tag filters compose with archive filters and search", async () => {
  const search = randomUUID();
  const folder = await createPersonalEnvelopeFolder(
    owner.id,
    { kind: "folder", name: "Archive folder" },
    database,
  );
  const tag = await createPersonalEnvelopeTag(
    owner.id,
    { kind: "tag", name: "Archive tag" },
    database,
  );

  for (const dashboardFilter of ["voided", "scheduled-deletion"] as const) {
    const status = dashboardFilter === "voided" ? "voided" : "completed";
    const matching = await createEnvelope(teammate.id, status, {
      title: search,
    });
    const wrongLabels = await createEnvelope(owner.id, status, {
      title: search,
    });
    const wrongSearch = await createEnvelope(owner.id, status, {
      title: "Unrelated archive title",
    });
    if (dashboardFilter === "scheduled-deletion") {
      for (const { envelopeId } of [matching, wrongLabels, wrongSearch])
        await scheduleForList(envelopeId);
    }
    for (const { envelopeId } of [matching, wrongSearch]) {
      await setEnvelopeOrganization(
        owner.id,
        envelopeId,
        { folderId: folder.id, tagIds: [tag.id] },
        database,
      );
    }
    assert.deepEqual(
      await listed(owner, "team", {
        dashboardFilter,
        search,
        folderId: folder.id,
        tagId: tag.id,
      }),
      [matching.envelopeId],
    );
  }
});

test("dashboard archive filters preserve Mine, My team, and Everyone scopes", async () => {
  const search = randomUUID();
  const archived = new Map<string, { voided: string; scheduled: string }>();
  for (const account of [owner, teammate, otherTeam, admin]) {
    const voided = await createEnvelope(account.id, "voided", {
      title: search,
    });
    const scheduled = await createEnvelope(account.id, "completed", {
      title: search,
    });
    await scheduleForList(scheduled.envelopeId);
    archived.set(account.id, {
      voided: voided.envelopeId,
      scheduled: scheduled.envelopeId,
    });
  }
  const draft = await createEnvelope(teammate.id, "draft", { title: search });
  // Even a schedule row cannot make another person's draft visible.
  await scheduleForList(draft.envelopeId);
  for (const [dashboardFilter, key] of [
    ["voided", "voided"],
    ["scheduled-deletion", "scheduled"],
  ] as const) {
    const id = (account: Account) => archived.get(account.id)![key];
    assert.deepEqual(await listed(owner, "mine", { search, dashboardFilter }), [
      id(owner),
    ]);
    assert.deepEqual(
      await listed(owner, "team", { search, dashboardFilter }),
      sorted(id(owner), id(teammate)),
    );
    assert.deepEqual(
      await listed(teammate, "team", { search, dashboardFilter }),
      sorted(
        id(owner),
        id(teammate),
        ...(key === "scheduled" ? [draft.envelopeId] : []),
      ),
    );
    assert.deepEqual(
      await listed(admin, "all", { search, dashboardFilter }),
      sorted(id(owner), id(teammate), id(otherTeam), id(admin)),
    );
    assert.deepEqual(
      await listed(outsider, "team", { search, dashboardFilter }),
      [],
    );
  }
  assert.deepEqual(
    await listed(owner, "team", { search, dashboardFilter: "all" }),
    [],
  );
});

test("dashboard scope availability ignores filters and search without exposing private drafts", async () => {
  const archivedOwner = await createAccount("user");
  await createEnvelope(archivedOwner.id, "voided");
  const archivePage = await listEnvelopesForUser(
    archivedOwner.id,
    { dashboardFilter: "all" },
    database,
  );
  assert.deepEqual(archivePage.envelopes, []);
  assert.equal(archivePage.hasAnyInScope, true);
  const unmatched = await listEnvelopesForUser(
    archivedOwner.id,
    { dashboardFilter: "completed", search: randomUUID() },
    database,
  );
  assert.deepEqual(unmatched.envelopes, []);
  assert.equal(unmatched.hasAnyInScope, true);

  const viewer = await createAccount("admin");
  const draftOwner = await createAccount("user");
  await createEnvelope(draftOwner.id, "draft");
  const actor = { email: admin.email, userId: admin.id };
  const team = await createTeam(actor, { name: randomUUID() }, database);
  createdTeams.push(team.id);
  await addTeamMember(actor, team.id, { email: viewer.email }, database);
  await addTeamMember(actor, team.id, { email: draftOwner.email }, database);
  for (const list of ["mine", "team"] as const) {
    const page = await lists[list](
      viewer.id,
      { dashboardFilter: "all" },
      database,
    );
    assert.deepEqual(page.envelopes, []);
    assert.equal(page.hasAnyInScope, false);
  }
  // Narrow Everyone to an empty search; public rows still establish scope.
  const everyone = await listAllEnvelopesForAdmin(
    viewer.id,
    { search: randomUUID() },
    database,
  );
  assert.deepEqual(everyone.envelopes, []);
  assert.equal(everyone.hasAnyInScope, true);
});

test("dashboard search finds an envelope by only its copy recipient email", async () => {
  const { envelopeId } = await createEnvelope(owner.id, "sent", {
    title: "Contract with a copy recipient",
  });
  const copyEmail = `${randomUUID()}@copy.example.test`;
  const viewers = [
    [owner, "mine"],
    [teammate, "team"],
    [admin, "all"],
  ] as const;
  const filters = { dashboardFilter: "all" as const, search: copyEmail };

  // Before adding the CC, the title, sender, and signing recipient do not match.
  for (const [viewer, list] of viewers) {
    assert.deepEqual(await listed(viewer, list, filters), []);
  }

  await database.query(
    `insert into signers (id, envelope_id, name, email, sign_order, status, role)
      values ($1, $2, 'Casey Copy', $3, 2, 'pending', 'cc')`,
    [randomUUID(), envelopeId, copyEmail],
  );

  for (const [viewer, list] of viewers) {
    assert.deepEqual(await listed(viewer, list, filters), [envelopeId]);
  }
});
