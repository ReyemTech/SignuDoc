import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";
import { ZodError } from "zod";

import { openTestDatabase } from "./db/test-database.ts";
import {
  createDraftEnvelope,
  getPrepareEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
} from "./envelopes.ts";
import { buildTemplatePdfKey } from "./services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";
import {
  createTemplateFromUpload,
  getTemplateDocumentForUser,
  getTemplateEditorDataForUser,
  getTemplateRolesDataForUser,
  replaceTemplateFields,
  replaceTemplateRoles,
} from "./template-editing.ts";
import {
  createDraftFromTemplate,
  listTemplatesForUser,
  saveEnvelopeAsTemplate,
  TemplateError,
} from "./templates.ts";

// A template set up straight from a PDF, against a real Postgres and real
// files: the upload, the roles, the fields, and that what comes out can be
// used like any other template. Run with `npm run test:db`.

let database: pg.Pool;
let storageDir: string;
let storageService: StorageService;
let sourcePdf: Uint8Array;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), "signudoc-template-edit-"));
  storageService = createStorageService({
    env: { STORAGE_DRIVER: "local", STORAGE_LOCAL_DIR: storageDir },
  });

  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);
  // Landscape, so the stored size is seen to be each page's own.
  pdf.addPage([842, 595]);
  sourcePdf = await pdf.save();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(storageDir, { force: true, recursive: true });
});

async function createUser(): Promise<string> {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );

  return userId;
}

function upload(userId: string, name = "Consulting agreement") {
  return createTemplateFromUpload(
    userId,
    {
      name,
      sourcePdf: {
        body: sourcePdf,
        contentType: "application/pdf",
        filename: "consulting.pdf",
      },
    },
    { database, storageService },
  );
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
    width: 0.2,
    x: 0.1,
    y,
    ...extra,
  };
}

function assertTemplateError(statusCode: number, message?: RegExp) {
  return (error: unknown): true => {
    assert.ok(error instanceof TemplateError, String(error));
    assert.equal(error.statusCode, statusCode);

    if (message) {
      assert.match(error.message, message);
    }

    return true;
  };
}

async function editorData(userId: string, templateId: string) {
  const data = await getTemplateEditorDataForUser(userId, templateId, {
    database,
    storageService,
  });

  assert.ok(data);

  return data;
}

test("a template starts from a PDF with one role and no fields, and says it is not ready", async () => {
  const userId = await createUser();
  const template = await upload(userId, "  Consulting agreement ");

  assert.equal(template.name, "Consulting agreement");
  assert.equal(
    (
      await storageService.headObject(
        buildTemplatePdfKey({ templateId: template.id, userId }),
      )
    ).exists,
    true,
  );

  const data = await editorData(userId, template.id);

  assert.deepEqual(
    data.roles.map(({ kind, name, step }) => ({ kind, name, step })),
    [{ kind: "signer", name: "Signer 1", step: 1 }],
  );
  assert.deepEqual(data.fields, []);
  assert.equal(data.fieldsRevision, 0);
  assert.deepEqual(data.pages, [
    { heightPt: 792, pageNumber: 1, widthPt: 612 },
    { heightPt: 595, pageNumber: 2, widthPt: 842 },
  ]);
  assert.equal(data.pdfUrl, `/api/templates/${template.id}/document`);

  const [listed] = await listTemplatesForUser(userId, database);

  assert.equal(listed?.id, template.id);
  assert.match(listed?.notReady ?? "", /place fields/);
  assert.equal(listed?.setUpHref, `/templates/${template.id}/prepare`);
});

test("an upload that is not a PDF, or has no name, makes no template", async () => {
  const userId = await createUser();

  await assert.rejects(
    createTemplateFromUpload(
      userId,
      {
        name: "Not a PDF",
        sourcePdf: {
          body: new TextEncoder().encode("hello"),
          contentType: "application/pdf",
          filename: "hello.pdf",
        },
      },
      { database, storageService },
    ),
  );
  await assert.rejects(upload(userId, "   "), ZodError);
  assert.deepEqual(await listTemplatesForUser(userId, database), []);
});

test("roles are named and put in order; a role that goes or approves loses its fields", async () => {
  const userId = await createUser();
  const template = await upload(userId);
  const [first] = (await editorData(userId, template.id)).roles;

  const named = await replaceTemplateRoles(
    userId,
    template.id,
    {
      roles: [
        { id: first!.id, name: "Client", step: 1 },
        { name: "Consultant", step: 1 },
        { kind: "approver", name: "Manager", step: 2 },
      ],
    },
    database,
  );

  assert.equal(named.redirectPath, `/templates/${template.id}/prepare`);
  // The first role keeps its id, so its fields stay its own.
  assert.equal(named.roles[0]?.id, first!.id);
  assert.deepEqual(
    named.roles.map(({ kind, name, step }) => ({ kind, name, step })),
    [
      { kind: "signer", name: "Client", step: 1 },
      { kind: "signer", name: "Consultant", step: 1 },
      { kind: "approver", name: "Manager", step: 2 },
    ],
  );

  const [client, consultant] = named.roles;
  const placed = await replaceTemplateFields(
    userId,
    template.id,
    {
      expectedRevision: (await editorData(userId, template.id)).fieldsRevision,
      fields: [
        field(client!.id, "signature", 0.1),
        field(consultant!.id, "signature", 0.2, { page: 2 }),
        field(consultant!.id, "text", 0.3, { label: "Day rate" }),
      ],
    },
    database,
  );

  assert.equal(placed.redirectPath, "/templates");
  assert.equal(placed.fields.length, 3);

  // The consultant now only approves: an approver has no fields.
  await replaceTemplateRoles(
    userId,
    template.id,
    {
      roles: [
        { id: client!.id, name: "Customer", step: 1 },
        { id: consultant!.id, kind: "approver", name: "Consultant", step: 2 },
      ],
    },
    database,
  );

  const afterApproving = await editorData(userId, template.id);

  assert.deepEqual(
    afterApproving.fields.map((placedField) => placedField.signerId),
    [client!.id],
  );
  assert.equal(afterApproving.roles[0]?.name, "Customer");

  // A role that is removed takes its fields along.
  await replaceTemplateRoles(
    userId,
    template.id,
    { roles: [{ name: "Someone new", step: 1 }] },
    database,
  );
  assert.deepEqual((await editorData(userId, template.id)).fields, []);

  // A role this template does not have is someone else's change.
  await assert.rejects(
    replaceTemplateRoles(
      userId,
      template.id,
      { roles: [{ id: randomUUID(), name: "Client" }] },
      database,
    ),
    assertTemplateError(409),
  );
  // Two roles of one name could not be told apart when it is used.
  await assert.rejects(
    replaceTemplateRoles(
      userId,
      template.id,
      { roles: [{ name: "Client" }, { name: "client" }] },
      database,
    ),
    ZodError,
  );
  await assert.rejects(
    replaceTemplateRoles(userId, template.id, { roles: [] }, database),
    ZodError,
  );
});

test("fields are saved like a draft's: never over a newer list, on a page, for a role that signs", async () => {
  const userId = await createUser();
  const template = await upload(userId);
  const { roles } = await replaceTemplateRoles(
    userId,
    template.id,
    {
      roles: [{ name: "Client" }, { kind: "approver", name: "Manager" }],
    },
    database,
  );
  const [client, manager] = roles;
  const { fieldsRevision } = await editorData(userId, template.id);
  const first = await replaceTemplateFields(
    userId,
    template.id,
    {
      expectedRevision: fieldsRevision,
      fields: [field(client!.id, "signature", 0.1)],
    },
    database,
  );

  assert.equal(first.fieldsRevision, fieldsRevision + 1);

  // Saved again from an editor that has not seen the save above.
  await assert.rejects(
    replaceTemplateFields(
      userId,
      template.id,
      { expectedRevision: fieldsRevision, fields: [] },
      database,
    ),
    assertTemplateError(409, /changed somewhere else/),
  );

  const save = (fields: unknown[]) =>
    replaceTemplateFields(
      userId,
      template.id,
      { expectedRevision: first.fieldsRevision, fields },
      database,
    );

  await assert.rejects(
    save([field(client!.id, "signature", 0.1, { page: 3 })]),
    assertTemplateError(400, /existing page/),
  );
  await assert.rejects(
    save([field(randomUUID(), "signature", 0.1)]),
    assertTemplateError(400, /signer in this template/),
  );
  await assert.rejects(
    save([field(manager!.id, "signature", 0.1)]),
    assertTemplateError(400, /Approvers/),
  );

  const id = randomUUID();

  await assert.rejects(
    save([
      field(client!.id, "signature", 0.1, { id }),
      field(client!.id, "text", 0.2, { id }),
    ]),
    assertTemplateError(400, /unique/),
  );

  // A field keeps its id from one save to the next, as the editor needs.
  const kept = await save([field(client!.id, "signature", 0.4, { id })]);

  assert.equal(kept.fields[0]?.id, id);
  assert.equal((await editorData(userId, template.id)).fields[0]?.id, id);
});

test("a finished template is ready, and each draft made from it has fields of its own", async () => {
  const userId = await createUser();
  const template = await upload(userId);
  const { roles } = await replaceTemplateRoles(
    userId,
    template.id,
    { roles: [{ name: "Client" }, { name: "Consultant" }] },
    database,
  );
  const [client, consultant] = roles;

  await replaceTemplateFields(
    userId,
    template.id,
    {
      fields: [
        field(client!.id, "signature", 0.1),
        field(consultant!.id, "signature", 0.2, { page: 2 }),
        field(client!.id, "date", 0.3),
      ],
    },
    database,
  );

  const [listed] = await listTemplatesForUser(userId, database);

  assert.equal(listed?.notReady, null);
  assert.equal(listed?.setUpHref, null);
  assert.deepEqual(listed?.roleNames, ["Client", "Consultant"]);

  const use = (title: string) =>
    createDraftFromTemplate(
      userId,
      template.id,
      {
        signers: [
          { email: "casey@example.test", name: "Casey Client" },
          { email: "cole@example.test", name: "Cole Consultant" },
        ],
        title,
      },
      { database, storageService },
    );
  // Field ids are unique across envelopes, so the second draft would fail
  // if it were given the template's own.
  const firstDraft = await use("Consulting agreement, Acme");
  const secondDraft = await use("Consulting agreement, Globex");
  const firstFields = (await getPrepareEnvelopeDataForUser(
    userId,
    firstDraft.envelopeId,
    { database },
  ))!.fields;
  const secondFields = (await getPrepareEnvelopeDataForUser(
    userId,
    secondDraft.envelopeId,
    { database },
  ))!.fields;
  const templateFieldIds = new Set(
    (await editorData(userId, template.id)).fields.map(
      (placedField) => placedField.id,
    ),
  );

  assert.equal(firstFields.length, 3);
  assert.equal(secondFields.length, 3);

  for (const draftField of [...firstFields, ...secondFields]) {
    assert.ok(!templateFieldIds.has(draftField.id!));
  }
});

test("only its owner sets a template up or reads its document", async () => {
  const ownerId = await createUser();
  const otherId = await createUser();
  const template = await upload(ownerId);

  assert.equal(
    await getTemplateEditorDataForUser(otherId, template.id, {
      database,
      storageService,
    }),
    null,
  );
  assert.equal(
    await getTemplateRolesDataForUser(otherId, template.id, database),
    null,
  );
  await assert.rejects(
    replaceTemplateRoles(
      otherId,
      template.id,
      { roles: [{ name: "Client" }] },
      database,
    ),
    assertTemplateError(404),
  );
  await assert.rejects(
    replaceTemplateFields(otherId, template.id, { fields: [] }, database),
    assertTemplateError(404),
  );
  await assert.rejects(
    getTemplateDocumentForUser(otherId, template.id, {
      database,
      storageService,
    }),
    assertTemplateError(404),
  );

  const document = await getTemplateDocumentForUser(ownerId, template.id, {
    database,
    storageService,
  });

  assert.deepEqual(document.body, sourcePdf);
  assert.equal(document.fileName, "consulting.pdf");
});

test("a template saved from an envelope opens in the editor, its pages read from the PDF", async () => {
  const userId = await createUser();
  const draft = await createDraftEnvelope(
    userId,
    {
      sourcePdf: { body: sourcePdf, filename: "lease.pdf" },
      title: "Lease",
    },
    { database, storageService },
  );
  const { signers } = await replaceDraftEnvelopeSigners(
    userId,
    draft.envelope.id,
    { signers: [{ email: "riley@example.test", name: "Riley Recipient" }] },
    database,
  );

  await replaceDraftEnvelopeFields(
    userId,
    draft.envelope.id,
    { fields: [field(signers[0]!.id, "signature", 0.1)] },
    database,
  );

  const template = await saveEnvelopeAsTemplate(
    userId,
    draft.envelope.id,
    { name: "Lease", roleNames: ["Tenant"] },
    { database, storageService },
  );

  // As one saved before templates kept their page sizes.
  await database.query(`update templates set pages = null where id = $1`, [
    template.id,
  ]);

  const data = await editorData(userId, template.id);

  assert.deepEqual(
    data.pages.map((page) => page.widthPt),
    [612, 842],
  );
  assert.equal(data.fields.length, 1);
  // Its fields had no ids; the editor gets some to tell them apart.
  assert.equal(typeof data.fields[0]?.id, "string");
});

test("roles saved from a page that has fallen behind are refused, so newer work stays", async () => {
  const userId = await createUser();
  const template = await upload(userId);
  // Two tabs open the roles page at the same revision.
  const opened = await getTemplateRolesDataForUser(
    userId,
    template.id,
    database,
  );

  assert.ok(opened);

  const [first] = opened.roles;
  // The first tab adds a role and places its field.
  const { roles } = await replaceTemplateRoles(
    userId,
    template.id,
    {
      expectedRevision: opened.fieldsRevision,
      roles: [{ id: first!.id, name: "Client" }, { name: "Consultant" }],
    },
    database,
  );

  await replaceTemplateFields(
    userId,
    template.id,
    { fields: [field(roles[1]!.id, "signature", 0.2)] },
    database,
  );

  // The second tab, still showing one role, presses Next.
  await assert.rejects(
    replaceTemplateRoles(
      userId,
      template.id,
      {
        expectedRevision: opened.fieldsRevision,
        roles: [{ id: first!.id, name: "Client" }],
      },
      database,
    ),
    assertTemplateError(409, /changed somewhere else/),
  );

  const kept = await editorData(userId, template.id);

  assert.deepEqual(
    kept.roles.map((role) => role.name),
    ["Client", "Consultant"],
  );
  assert.equal(kept.fields.length, 1);

  // Opened again, the page has the latest revision and can save.
  const reopened = await getTemplateRolesDataForUser(
    userId,
    template.id,
    database,
  );

  await replaceTemplateRoles(
    userId,
    template.id,
    {
      expectedRevision: reopened!.fieldsRevision,
      roles: reopened!.roles.map((role) => ({
        id: role.id,
        kind: role.kind,
        name: role.name,
        step: role.step,
      })),
    },
    database,
  );
});
