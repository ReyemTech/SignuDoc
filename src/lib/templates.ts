import { randomUUID } from "node:crypto";

import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryMany,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import {
  createDraftEnvelope,
  deleteDraftEnvelope,
  EnvelopeDocumentAccessError,
  findUnreadableDropdown,
  getDraftEnvelopeDocumentForUser,
  getPrepareEnvelopeDataForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
} from "./envelopes.ts";
import {
  countAnswerableFields,
  describeChoiceFieldProblem,
  findChoiceFieldProblem,
} from "./field-choices.ts";
import { sharesTeamCondition } from "./envelope-access.ts";
import { fieldPlacementListSchema } from "./schemas/field.ts";
import {
  saveTemplateSchema,
  templateRolesSchema,
  templateSharingSchema,
  useTemplateSchema,
  type TemplateRole,
} from "./schemas/template.ts";
import {
  DocumentImportError,
  importPdfDocument,
} from "./services/document-import.ts";
import { buildTemplatePdfKey } from "./services/storage-keys.ts";
import { normalizeSigningSteps } from "./signing-steps.ts";
import {
  createStorageService,
  StorageObjectNotFoundError,
  type StorageService,
} from "./services/storage.ts";

// A template is a document, the fields placed on it and its signing order,
// kept so the same thing can be sent again. It names no one: each place in
// the signing order is a role ("Client"), filled in when the template is
// used. It is made from an envelope and turned back into a draft envelope,
// so everything a draft can hold, a template can hold.
//
// A template is its owner's alone until they share it with their teams.
// Then everyone on a team with the owner can see it and use it, as can an
// administrator, who may also delete it. Only the owner shares it or stops
// sharing it. A draft made from it is an ordinary draft of the person who
// made it, like one made from their own template. Private templates stay
// private from administrators too, as drafts do.

/** A guard on storage, not a product limit anyone should run into. */
export const MAX_TEMPLATES_PER_USER = 100;

export const UNUSABLE_TEMPLATE_MESSAGE =
  "This template can no longer be used. Delete it, then save the document as a template again.";

export class TemplateError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "TemplateError";
    this.statusCode = statusCode;
  }
}

type TemplateOptions = {
  database?: DbPool;
  storageService?: StorageService;
};

/** Refuses another template for a user who already has the most allowed. */
export async function assertRoomForTemplate(
  userId: string,
  database: DbExecutor,
): Promise<void> {
  const existing = await queryOne<{ total: number }>(
    database,
    `SELECT count(*)::int AS total FROM templates WHERE user_id = $1`,
    [userId],
  );

  if ((existing?.total ?? 0) >= MAX_TEMPLATES_PER_USER) {
    throw new TemplateError(
      `You have ${String(MAX_TEMPLATES_PER_USER)} templates, which is the most an account can keep. Delete one to save another.`,
      409,
    );
  }
}

type TemplateRow = {
  createdAt: number;
  fields: unknown;
  id: string;
  name: string;
  ownerEmail: string;
  ownerName: string | null;
  ownerUserId: string;
  pageCount: number;
  roles: unknown;
  sharedWithTeams: boolean;
  sourcePdfFilename: string;
  sourcePdfKey: string;
};

export type TemplateListItem = {
  createdAtLabel: string;
  fieldCountLabel: string;
  id: string;
  name: string;
  /**
   * Why it cannot be sent as it stands, such as a signer with no Signature
   * field, or null when it is ready. A template set up from a PDF is
   * listed as soon as it is uploaded, and may be left before it is done.
   */
  notReady: string | null;
  /** Who saved it, when that is someone else; null for the viewer's own. */
  owner: { email: string; name: string | null } | null;
  pageCountLabel: string;
  /** In signing order. */
  roleNames: string[];
  /** Where to finish setting it up, when it is not ready and can be. */
  setUpHref: string | null;
  sharedWithTeams: boolean;
};

/** A template that was used or deleted, for the route's audit record. */
export type TemplateReference = {
  id: string;
  name: string;
  ownerEmail: string | null;
  ownerUserId: string;
};

/** What the "use this template" form needs. */
export type UseTemplateData = {
  fieldCountLabel: string;
  id: string;
  name: string;
  pageCountLabel: string;
  roles: TemplateRole[];
};

export type SavedTemplate = {
  id: string;
  name: string;
};

export type DraftFromTemplate = {
  envelopeId: string;
  redirectPath: string;
  /** The template it came from, for the caller's audit record. */
  template: TemplateReference;
};

const TEMPLATE_COLUMNS = `
  templates.id,
  templates.name,
  templates.page_count AS "pageCount",
  templates.roles,
  templates.fields,
  templates.source_pdf_key AS "sourcePdfKey",
  templates.source_pdf_filename AS "sourcePdfFilename",
  templates.created_at AS "createdAt",
  templates.user_id AS "ownerUserId",
  templates.shared_with_teams AS "sharedWithTeams",
  owner.email AS "ownerEmail",
  owner.name AS "ownerName"
`;

const TEMPLATE_FROM = `
  FROM templates
  JOIN public."user" owner ON owner.id = templates.user_id
`;

/** SQL that is true when the account `viewer` (such as "$1") is an administrator. */
function isAdminCondition(viewer: string): string {
  return `EXISTS (SELECT 1 FROM public."user" viewer WHERE viewer.id = ${viewer} AND viewer.role = 'admin')`;
}

/**
 * SQL that is true when the account `viewer` may see and use the template
 * row: it is theirs, or it is shared and they are on a team with its owner
 * or are an administrator.
 */
export function templateVisibleCondition(viewer: string): string {
  return `(
    templates.user_id = ${viewer}
    OR (
      templates.shared_with_teams
      AND (${sharesTeamCondition(viewer, "templates")} OR ${isAdminCondition(viewer)})
    )
  )`;
}

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

function countLabel(count: number, singular: string): string {
  return `${String(count)} ${count === 1 ? singular : `${singular}s`}`;
}

// A list must still open when one template's stored contents cannot be
// read, so the names and the count are taken leniently here. Using a
// template checks them properly.
function readRoleNames(roles: unknown): string[] {
  if (!Array.isArray(roles)) {
    return [];
  }

  return roles.flatMap((role: unknown) =>
    typeof role === "object" &&
    role !== null &&
    "name" in role &&
    typeof role.name === "string"
      ? [role.name]
      : [],
  );
}

function countFields(fields: unknown): number {
  if (!Array.isArray(fields)) {
    return 0;
  }

  return countAnswerableFields(
    fields.flatMap((field: unknown) =>
      typeof field === "object" && field !== null
        ? [
            {
              groupId:
                "groupId" in field && typeof field.groupId === "string"
                  ? field.groupId
                  : undefined,
              type: "type" in field ? String(field.type) : "",
            },
          ]
        : [],
    ),
    () => true,
  );
}

async function getTemplateRow(
  userId: string,
  templateId: string,
  database: DbExecutor,
): Promise<TemplateRow | null> {
  return queryOne<TemplateRow>(
    database,
    `SELECT ${TEMPLATE_COLUMNS} ${TEMPLATE_FROM} WHERE templates.id = $1 AND ${templateVisibleCondition("$2")}`,
    [templateId, userId],
  );
}

function toReference(row: TemplateRow): TemplateReference {
  return {
    id: row.id,
    name: row.name,
    ownerEmail: row.ownerEmail,
    ownerUserId: row.ownerUserId,
  };
}

/** The template, when `userId` may use it, for a route's audit record. */
export async function getTemplateReference(
  userId: string,
  templateId: string,
  database: DbExecutor = getDb(),
): Promise<TemplateReference | null> {
  const row = await getTemplateRow(userId, templateId, database);

  return row ? toReference(row) : null;
}

export async function listTemplatesForUser(
  userId: string,
  database: DbExecutor = getDb(),
): Promise<TemplateListItem[]> {
  const rows = await queryMany<TemplateRow>(
    database,
    `
      SELECT ${TEMPLATE_COLUMNS}
      ${TEMPLATE_FROM}
      WHERE ${templateVisibleCondition("$1")}
      ORDER BY templates.created_at DESC, templates.id ASC
    `,
    [userId],
  );

  return rows.map((row) => {
    const roles = templateRolesSchema.safeParse(row.roles);
    const notReady = roles.success
      ? describeUnsendableTemplate(roles.data, row.fields)
      : UNUSABLE_TEMPLATE_MESSAGE;
    const isOwn = row.ownerUserId === userId;

    return {
      createdAtLabel: dateFormatter.format(new Date(row.createdAt * 1000)),
      fieldCountLabel: countLabel(countFields(row.fields), "field"),
      id: row.id,
      name: row.name,
      notReady,
      owner: isOwn ? null : { email: row.ownerEmail, name: row.ownerName },
      pageCountLabel: countLabel(row.pageCount, "page"),
      roleNames: readRoleNames(row.roles),
      // Only the owner can open the editor.
      setUpHref:
        isOwn &&
        notReady !== null &&
        notReady !== UNUSABLE_TEMPLATE_MESSAGE &&
        roles.success
          ? `/templates/${encodeURIComponent(row.id)}/prepare`
          : null,
      sharedWithTeams: row.sharedWithTeams,
    };
  });
}

export type TemplateForBulkSend = UseTemplateData & {
  fields: unknown;
  /** Who saved it: someone else's, for a teammate's shared template. */
  ownerUserId: string;
  sourcePdfFilename: string;
  sourcePdfKey: string;
};

/**
 * Whether this template can be sent as it stands: someone has to sign,
 * every signer role needs a signature field, an approver role has no
 * fields, and choice fields must be finished. Saved from a draft
 * that was still being prepared, it is kept, but it cannot go out.
 */
export function describeUnsendableTemplate(
  roles: readonly TemplateRole[],
  fields: unknown,
): string | null {
  if (roles.length === 0) {
    return "Add signers and place fields before sending this envelope.";
  }

  const parsed = fieldPlacementListSchema.safeParse(fields);

  if (!parsed.success) {
    return UNUSABLE_TEMPLATE_MESSAGE;
  }

  if (parsed.data.length === 0) {
    return "Add signers and place fields before sending this envelope.";
  }

  const roleIds = new Set(roles.map((role) => role.id));

  if (parsed.data.some((field) => !roleIds.has(field.signerId))) {
    return UNUSABLE_TEMPLATE_MESSAGE;
  }

  if (!roles.some((role) => role.kind !== "approver")) {
    return "Add at least one signer. Approvers approve or reject, so someone else has to sign.";
  }

  const approverWithFields = roles.find(
    (role) =>
      role.kind === "approver" &&
      parsed.data.some((field) => field.signerId === role.id),
  );

  if (approverWithFields) {
    return `${approverWithFields.name} is an approver, and approvers have no fields. Remove their fields, or make them a signer.`;
  }

  const missing = roles.find(
    (role) =>
      role.kind !== "approver" &&
      !parsed.data.some(
        (field) => field.signerId === role.id && field.type === "signature",
      ),
  );

  if (missing) {
    return `Every signer must have at least one Signature field before sending. ${missing.name} is missing one.`;
  }

  const choiceProblem = findChoiceFieldProblem(parsed.data);

  if (!choiceProblem) {
    return null;
  }

  return describeChoiceFieldProblem(
    choiceProblem,
    roles.find((role) => role.id === choiceProblem.signerId)?.name ??
      "a signer",
  );
}

/**
 * Whether any dropdown on the template is too small to show one of its
 * choices at a readable size on the template's PDF, in words for the
 * sender, or null. Mirrors sendDraftEnvelope so Send to many rejects an
 * unreadable dropdown before preview marks rows Ready or creates drafts.
 */
export async function describeTemplateDropdownProblem(
  roles: readonly TemplateRole[],
  fields: unknown,
  sourcePdf: { filename: string; key: string },
  storageService?: StorageService,
): Promise<string | null> {
  const parsed = fieldPlacementListSchema.safeParse(fields);

  if (!parsed.success) {
    return UNUSABLE_TEMPLATE_MESSAGE;
  }

  if (
    !parsed.data.some(
      (field) => field.type === "dropdown" && (field.options?.length ?? 0) > 0,
    )
  ) {
    return null;
  }

  const resolvedStorage = storageService ?? createStorageService();
  let sourcePdfBody: Uint8Array;

  try {
    sourcePdfBody = (await resolvedStorage.getObject(sourcePdf.key)).body;
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
    }

    throw error;
  }

  let imported: Awaited<ReturnType<typeof importPdfDocument>>;

  try {
    imported = await importPdfDocument({
      body: sourcePdfBody,
      contentType: "application/pdf",
      filename: sourcePdf.filename,
    });
  } catch (error) {
    if (error instanceof DocumentImportError) {
      throw new TemplateError(error.message, 400);
    }

    throw error;
  }

  return findUnreadableDropdown(roles, parsed.data, imported.pages);
}

export async function getTemplateForBulkSend(
  userId: string,
  templateId: string,
  database: DbExecutor = getDb(),
  {
    checkDropdownReadability = true,
    storageService,
  }: {
    checkDropdownReadability?: boolean;
    storageService?: StorageService;
  } = {},
): Promise<TemplateForBulkSend | null> {
  const row = await getTemplateRow(userId, templateId, database);

  if (!row) {
    return null;
  }

  const roles = templateRolesSchema.safeParse(row.roles);

  if (!roles.success) {
    throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
  }

  if (
    checkDropdownReadability &&
    describeUnsendableTemplate(roles.data, row.fields) === null
  ) {
    const dropdownProblem = await describeTemplateDropdownProblem(
      roles.data,
      row.fields,
      {
        filename: row.sourcePdfFilename,
        key: row.sourcePdfKey,
      },
      storageService,
    );

    if (dropdownProblem) {
      throw new TemplateError(dropdownProblem, 400);
    }
  }

  return {
    fieldCountLabel: countLabel(countFields(row.fields), "field"),
    fields: row.fields,
    id: row.id,
    name: row.name,
    ownerUserId: row.ownerUserId,
    pageCountLabel: countLabel(row.pageCount, "page"),
    roles: roles.data,
    sourcePdfFilename: row.sourcePdfFilename,
    sourcePdfKey: row.sourcePdfKey,
  };
}

export async function getUseTemplateDataForUser(
  userId: string,
  templateId: string,
  database: DbExecutor = getDb(),
): Promise<UseTemplateData | null> {
  const template = await getTemplateForBulkSend(userId, templateId, database, {
    checkDropdownReadability: false,
  });

  if (!template) {
    return null;
  }

  return {
    fieldCountLabel: template.fieldCountLabel,
    id: template.id,
    name: template.name,
    pageCountLabel: template.pageCountLabel,
    roles: template.roles,
  };
}

/**
 * Keeps an envelope's document, fields and signing order as a template.
 * Any envelope of the user's will do, sent or not: only where the fields
 * are is copied, never what was entered in them, and the signers' names
 * and addresses are left behind.
 */
export async function saveEnvelopeAsTemplate(
  userId: string,
  envelopeId: string,
  input: unknown,
  {
    database = getDb(),
    storageService = createStorageService(),
  }: TemplateOptions = {},
): Promise<SavedTemplate> {
  const parsedInput = saveTemplateSchema.parse(input);
  const envelope = await getPrepareEnvelopeDataForUser(userId, envelopeId, {
    database,
  });

  if (!envelope) {
    throw new TemplateError("Envelope not found.", 404);
  }

  const signers = [...envelope.signers].sort(
    (left, right) => left.order - right.order,
  );

  if (signers.length === 0) {
    throw new TemplateError(
      "Add at least one signer before saving this as a template.",
      400,
    );
  }

  const roleNames =
    parsedInput.roleNames ??
    signers.map((_, index) => `Signer ${String(index + 1)}`);

  if (roleNames.length !== signers.length) {
    throw new TemplateError(
      "The signers of this envelope have changed. Reload the page and try again.",
      409,
    );
  }

  // Each role keeps its signer's step, so roles that signed at the same
  // time still do when the template is used, and whether they sign or
  // approve.
  const steps = normalizeSigningSteps(signers.map((signer) => signer.step));
  const roles = templateRolesSchema.parse(
    roleNames.map((name, index) => ({
      id: randomUUID(),
      kind: signers[index]?.role ?? "signer",
      name,
      step: steps[index],
    })),
  );
  const roleIdBySignerId = new Map(
    signers.map((signer, index) => [signer.id, roles[index]!.id] as const),
  );
  // Where each field is and what kind it is. Anything a signer entered
  // stays with the envelope.
  const fields = fieldPlacementListSchema.parse(
    envelope.fields.flatMap((field) => {
      const roleId = roleIdBySignerId.get(field.signerId);

      return roleId
        ? [
            {
              dateFormat: field.dateFormat,
              groupId: field.groupId,
              height: field.height,
              label: field.label,
              options: field.options,
              page: field.page,
              required: field.required,
              selectionCount: field.selectionCount,
              selectionRule: field.selectionRule,
              signerId: roleId,
              type: field.type,
              width: field.width,
              x: field.x,
              y: field.y,
            },
          ]
        : [];
    }),
  );

  // Before the document is copied, so a full account costs no upload. It is
  // counted again when the template is stored.
  await assertRoomForTemplate(userId, database);

  let document: Awaited<ReturnType<typeof getDraftEnvelopeDocumentForUser>>;

  try {
    document = await getDraftEnvelopeDocumentForUser(userId, envelopeId, {
      database,
      storageService,
    });
  } catch (error) {
    if (error instanceof EnvelopeDocumentAccessError) {
      throw new TemplateError(
        "This envelope's document is no longer available, so it cannot be saved as a template.",
        error.statusCode,
      );
    }

    throw error;
  }

  return storeNewTemplate(
    userId,
    {
      fields,
      name: parsedInput.name,
      pageCount: envelope.pageCount,
      pages: envelope.pages.map((page) => ({
        heightPt: page.heightPt,
        pageNumber: page.pageNumber,
        widthPt: page.widthPt,
      })),
      roles,
      sharedWithTeams: parsedInput.sharedWithTeams,
      sourcePdf: { body: document.body, fileName: document.fileName },
    },
    { database, storageService },
  );
}

/** The size of one page of a template's document, as the editor draws it. */
export type TemplatePage = {
  heightPt: number;
  pageNumber: number;
  widthPt: number;
};

/**
 * Stores a new template: its document first, then the row that points at
 * it. If the row cannot be stored, the document is removed again.
 */
export async function storeNewTemplate(
  userId: string,
  input: {
    fields: readonly unknown[];
    name: string;
    pageCount: number;
    pages: readonly TemplatePage[];
    roles: readonly TemplateRole[];
    sharedWithTeams?: boolean;
    sourcePdf: { body: Uint8Array; fileName: string };
  },
  {
    database = getDb(),
    storageService = createStorageService(),
  }: TemplateOptions = {},
): Promise<SavedTemplate> {
  const templateId = randomUUID();
  const sourcePdfKey = buildTemplatePdfKey({ templateId, userId });
  const now = Math.floor(Date.now() / 1000);

  await storageService.putObject({
    body: input.sourcePdf.body,
    contentType: "application/pdf",
    key: sourcePdfKey,
  });

  try {
    await withTransaction(async (tx) => {
      // Two saves at the same moment would both pass the count above. Here
      // the saves of one user take turns, and each counts what the one
      // before it stored.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 13))", [
        userId,
      ]);
      await assertRoomForTemplate(userId, tx);
      await tx.query(
        `
          INSERT INTO templates (
            id,
            user_id,
            name,
            source_pdf_key,
            source_pdf_filename,
            source_pdf_size_bytes,
            page_count,
            roles,
            fields,
            pages,
            shared_with_teams,
            created_at,
            updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $12, $11, $11)
        `,
        [
          templateId,
          userId,
          input.name,
          sourcePdfKey,
          input.sourcePdf.fileName,
          input.sourcePdf.body.length,
          input.pageCount,
          JSON.stringify(input.roles),
          JSON.stringify(input.fields),
          JSON.stringify(input.pages),
          now,
          input.sharedWithTeams ?? false,
        ],
      );
    }, database);
  } catch (error) {
    // Nothing points at the copy, so nothing would ever remove it.
    await storageService.deleteObject(sourcePdfKey).catch(() => undefined);
    throw error;
  }

  return { id: templateId, name: input.name };
}

export const TEMPLATE_ROLES_CHANGED_MESSAGE =
  "This template's signers changed in the meantime. Open the template again and start over.";

/** Whether two role lists put the same roles in the same places. */
function sameRoleOrder(
  left: readonly TemplateRole[],
  right: readonly TemplateRole[],
): boolean {
  return (
    left.length === right.length &&
    left.every((role, index) => {
      const other = right[index];

      return (
        other !== undefined &&
        role.id === other.id &&
        (role.kind ?? "signer") === (other.kind ?? "signer") &&
        role.step === other.step
      );
    })
  );
}

/**
 * Starts a draft envelope from a template: the template's document and
 * fields, with a person named for each role. The draft is an ordinary one
 * from then on, and changing it does not change the template.
 */
export async function createDraftFromTemplate(
  userId: string,
  templateId: string,
  input: unknown,
  {
    database = getDb(),
    expectedRoles,
    storageService = createStorageService(),
  }: TemplateOptions & {
    /**
     * The roles as a batch read them when it started. A batch matches each
     * row's people to the roles by place, so if the owner has since
     * reordered them or changed who signs or approves, the row is refused
     * rather than sent to the wrong places.
     */
    expectedRoles?: readonly TemplateRole[];
  } = {},
): Promise<DraftFromTemplate> {
  const parsedInput = useTemplateSchema.parse(input);
  const template = await getTemplateRow(userId, templateId, database);

  if (!template) {
    throw new TemplateError("Template not found.", 404);
  }

  const roles = templateRolesSchema.safeParse(template.roles);
  const fields = fieldPlacementListSchema.safeParse(template.fields);

  if (!roles.success || !fields.success) {
    throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
  }

  if (
    (expectedRoles && !sameRoleOrder(expectedRoles, roles.data)) ||
    (parsedInput.roleIds &&
      (parsedInput.roleIds.length !== roles.data.length ||
        parsedInput.roleIds.some((id, index) => roles.data[index]?.id !== id)))
  ) {
    throw new TemplateError(TEMPLATE_ROLES_CHANGED_MESSAGE, 409);
  }

  const roleIds = new Set(roles.data.map((role) => role.id));

  if (fields.data.some((field) => !roleIds.has(field.signerId))) {
    throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
  }

  if (parsedInput.signers.length !== roles.data.length) {
    throw new TemplateError(
      "Name one person for each signer in this template.",
      400,
    );
  }

  let sourcePdf: Uint8Array;

  try {
    sourcePdf = (await storageService.getObject(template.sourcePdfKey)).body;
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
    }

    throw error;
  }

  const draft = await createDraftEnvelope(
    userId,
    {
      sourcePdf: {
        body: sourcePdf,
        contentType: "application/pdf",
        filename: template.sourcePdfFilename,
      },
      title: parsedInput.title,
    },
    { database, storageService },
  );
  const envelopeId = draft.envelope.id;

  try {
    const roleSteps = roles.data.every((role) => role.step !== undefined)
      ? roles.data.map((role) => role.step)
      : null;
    const saved = await replaceDraftEnvelopeSigners(
      userId,
      envelopeId,
      {
        // The roles' steps, when the template has them. One saved before
        // steps existed has none, and its people sign one after the other.
        signers: parsedInput.signers.map((signer, index) => ({
          ...signer,
          role: roles.data[index]?.kind ?? "signer",
          ...(roleSteps ? { signingStep: roleSteps[index] } : {}),
        })),
      },
      database,
    );
    const signerIdByOrder = new Map(
      saved.signers.map((signer) => [signer.signOrder, signer.id] as const),
    );
    const signerIdByRoleId = new Map(
      roles.data.map(
        (role, index) => [role.id, signerIdByOrder.get(index + 1)] as const,
      ),
    );

    await replaceDraftEnvelopeFields(
      userId,
      envelopeId,
      {
        fields: fields.data.map((field) => ({
          ...field,
          // A template set up in the editor keeps its fields' ids. Each
          // draft made from it gets new ones, as ids are unique across
          // envelopes.
          id: undefined,
          signerId: signerIdByRoleId.get(field.signerId),
        })),
      },
      database,
    );
  } catch (error) {
    // Half a draft is worse than none: the sender would find a document
    // with no fields on it and no sign of why.
    await deleteDraftEnvelope(userId, envelopeId, {
      database,
      storageService,
    }).catch(() => undefined);

    throw error;
  }

  return {
    envelopeId,
    // Everything is already in place, so the sender lands where they can
    // check it and send. The earlier steps are one click back.
    redirectPath: `/envelopes/${envelopeId}/review`,
    template: toReference(template),
  };
}

/**
 * Deletes a template: the owner's own, or, for an administrator, one that
 * its owner shared. Returns what was deleted, so the caller can record an
 * administrator removing someone else's.
 */
export async function deleteTemplate(
  userId: string,
  templateId: string,
  {
    database = getDb(),
    storageService = createStorageService(),
  }: TemplateOptions = {},
): Promise<TemplateReference> {
  const template = await queryOne<TemplateReference & { sourcePdfKey: string }>(
    database,
    `
      SELECT
        templates.id,
        templates.name,
        templates.user_id AS "ownerUserId",
        owner.email AS "ownerEmail",
        templates.source_pdf_key AS "sourcePdfKey"
      ${TEMPLATE_FROM}
      WHERE templates.id = $1
        AND (
          templates.user_id = $2
          OR (templates.shared_with_teams AND ${isAdminCondition("$2")})
        )
    `,
    [templateId, userId],
  );

  if (!template) {
    throw new TemplateError("Template not found.", 404);
  }

  // The document goes first and the template only once it is gone. If
  // storage fails, the template is still listed, and deleting it again
  // tries again. The other way round, a failure would leave a document that
  // nothing points to, which nothing would ever remove. Envelopes made from
  // the template have their own copies of the document.
  try {
    await storageService.deleteObject(template.sourcePdfKey);
  } catch (error) {
    console.error(
      `Failed to delete the document of template ${templateId}:`,
      error,
    );

    throw new TemplateError(
      "The template's document could not be deleted, so the template was kept. Try again in a moment.",
      503,
    );
  }

  await database.query(`DELETE FROM templates WHERE id = $1`, [templateId]);

  return {
    id: template.id,
    name: template.name,
    ownerEmail: template.ownerEmail,
    ownerUserId: template.ownerUserId,
  };
}

/**
 * Shares the owner's template with their teams, or stops sharing it. Only
 * the owner may. Drafts already made from it are their makers' and stay.
 * Returns the template, or null when sharing was already as asked.
 */
export async function setTemplateSharing(
  userId: string,
  templateId: string,
  input: unknown,
  database: DbExecutor = getDb(),
): Promise<(TemplateReference & { sharedWithTeams: boolean }) | null> {
  const { sharedWithTeams } = templateSharingSchema.parse(input);
  const current = await queryOne<{ name: string; sharedWithTeams: boolean }>(
    database,
    `
      SELECT name, shared_with_teams AS "sharedWithTeams"
      FROM templates
      WHERE id = $1 AND user_id = $2
    `,
    [templateId, userId],
  );

  if (!current) {
    throw new TemplateError("Template not found.", 404);
  }

  if (current.sharedWithTeams === sharedWithTeams) {
    return null;
  }

  await database.query(
    `
      UPDATE templates
      SET shared_with_teams = $3, updated_at = $4
      WHERE id = $1 AND user_id = $2
    `,
    [templateId, userId, sharedWithTeams, Math.floor(Date.now() / 1000)],
  );

  return {
    id: templateId,
    name: current.name,
    ownerEmail: null,
    ownerUserId: userId,
    sharedWithTeams,
  };
}
