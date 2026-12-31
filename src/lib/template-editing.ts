import { randomUUID } from "node:crypto";

import { z } from "zod";

import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import { FIELDS_CHANGED_MESSAGE } from "./envelopes.ts";
import {
  fieldPlacementListSchema,
  fieldPlacementSchema,
  replaceFieldsSchema,
  type FieldPlacement,
} from "./schemas/field.ts";
import {
  templateNameSchema,
  templateRoleNameSchema,
  templateRolesSchema,
  type TemplateRole,
} from "./schemas/template.ts";
import {
  DocumentImportError,
  importPdfDocument,
} from "./services/document-import.ts";
import {
  createStorageService,
  StorageObjectNotFoundError,
  type StorageService,
} from "./services/storage.ts";
import {
  describeSignerLimit,
  getMaxSignersPerEnvelope,
} from "./signer-limit.ts";
import { normalizeSigningSteps, SigningStepError } from "./signing-steps.ts";
import {
  assertRoomForTemplate,
  storeNewTemplate,
  TemplateError,
  UNUSABLE_TEMPLATE_MESSAGE,
  type SavedTemplate,
  type TemplatePage,
} from "./templates.ts";
import { MAX_SIGNERS_CEILING, recipientRoles } from "./types/domain.ts";

// A template set up straight from a PDF, the way a draft is: the PDF is
// uploaded, the roles are named, and the fields are placed, each step
// saved as it goes. Only the template's owner sets it up. Nothing here
// names a person: a role is filled in when the template is used.

type TemplateEditingOptions = {
  database?: DbPool;
  storageService?: StorageService;
};

/** A placed field as the editor knows it, with an id that stays put. */
export type TemplateEditorField = FieldPlacement & { id: string };

/** What the template's field editor needs. */
export type TemplateEditorData = {
  fields: TemplateEditorField[];
  /** Sent back with each save, so a save from an older page is refused. */
  fieldsRevision: number;
  id: string;
  name: string;
  pages: TemplatePage[];
  pdfUrl: string;
  roles: TemplateRole[];
};

/** What the roles step needs. */
export type TemplateRolesData = {
  /**
   * Sent back with the roles, so a save from a page that has fallen behind
   * (another tab, say) is refused instead of undoing newer work.
   */
  fieldsRevision: number;
  id: string;
  name: string;
  roles: TemplateRole[];
};

type EditableTemplateRow = {
  fields: unknown;
  fieldsRevision: number;
  id: string;
  name: string;
  pageCount: number;
  pages: unknown;
  roles: unknown;
  sourcePdfFilename: string;
  sourcePdfKey: string;
};

const EDITABLE_TEMPLATE_COLUMNS = `
  id,
  name,
  page_count AS "pageCount",
  pages,
  roles,
  fields,
  fields_revision AS "fieldsRevision",
  source_pdf_key AS "sourcePdfKey",
  source_pdf_filename AS "sourcePdfFilename"
`;

const templatePagesSchema = z
  .array(
    z.object({
      heightPt: z.number().positive(),
      pageNumber: z.number().int().positive(),
      widthPt: z.number().positive(),
    }),
  )
  .min(1);

/** The first role of a template that has just been uploaded. */
function firstRole(): TemplateRole {
  return { id: randomUUID(), kind: "signer", name: "Signer 1", step: 1 };
}

async function readEditableTemplate(
  userId: string,
  templateId: string,
  database: DbExecutor,
  { forUpdate = false }: { forUpdate?: boolean } = {},
): Promise<EditableTemplateRow | null> {
  return queryOne<EditableTemplateRow>(
    database,
    `
      SELECT ${EDITABLE_TEMPLATE_COLUMNS}
      FROM templates
      WHERE id = $1 AND user_id = $2
      ${forUpdate ? "FOR UPDATE" : ""}
    `,
    [templateId, userId],
  );
}

function parseRoles(roles: unknown): TemplateRole[] {
  const parsed = templateRolesSchema.safeParse(roles);

  if (!parsed.success) {
    throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
  }

  return parsed.data;
}

function parseFields(fields: unknown): FieldPlacement[] {
  const parsed = fieldPlacementListSchema.safeParse(fields);

  if (!parsed.success) {
    throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
  }

  return parsed.data;
}

/**
 * The size of each page. Stored for a template set up from a PDF; one
 * saved before that has none, and it is read from the document.
 */
async function readTemplatePages(
  row: EditableTemplateRow,
  storageService: StorageService,
): Promise<TemplatePage[]> {
  const stored = templatePagesSchema.safeParse(row.pages);

  if (stored.success) {
    return stored.data;
  }

  let body: Uint8Array;

  try {
    body = (await storageService.getObject(row.sourcePdfKey)).body;
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
    }

    throw error;
  }

  try {
    const imported = await importPdfDocument({
      body,
      contentType: "application/pdf",
      filename: row.sourcePdfFilename,
    });

    return imported.pages;
  } catch (error) {
    if (error instanceof DocumentImportError) {
      throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
    }

    throw error;
  }
}

/**
 * Starts a template from an uploaded PDF, with one role ("Signer 1") and
 * no fields. It is listed at once, and says it is not ready to send until
 * every signer has a Signature field.
 */
export async function createTemplateFromUpload(
  userId: string,
  input: {
    name: unknown;
    sourcePdf: { body: Uint8Array; contentType: string; filename: string };
  },
  {
    database = getDb(),
    storageService = createStorageService(),
  }: TemplateEditingOptions = {},
): Promise<SavedTemplate> {
  const name = templateNameSchema.parse(input.name);
  const imported = await importPdfDocument({
    body: input.sourcePdf.body,
    contentType: input.sourcePdf.contentType,
    filename: input.sourcePdf.filename,
  });

  // Before the document is stored, so a full account costs no upload. It
  // is counted again when the template is stored.
  await assertRoomForTemplate(userId, database);

  return storeNewTemplate(
    userId,
    {
      fields: [],
      name,
      pageCount: imported.pageCount,
      pages: imported.pages,
      roles: [firstRole()],
      sourcePdf: { body: input.sourcePdf.body, fileName: imported.filename },
    },
    { database, storageService },
  );
}

export async function getTemplateRolesDataForUser(
  userId: string,
  templateId: string,
  database: DbExecutor = getDb(),
): Promise<TemplateRolesData | null> {
  const row = await readEditableTemplate(userId, templateId, database);

  if (!row) {
    return null;
  }

  return {
    fieldsRevision: row.fieldsRevision,
    id: row.id,
    name: row.name,
    roles: parseRoles(row.roles),
  };
}

export async function getTemplateEditorDataForUser(
  userId: string,
  templateId: string,
  {
    database = getDb(),
    storageService = createStorageService(),
  }: TemplateEditingOptions = {},
): Promise<TemplateEditorData | null> {
  const row = await readEditableTemplate(userId, templateId, database);

  if (!row) {
    return null;
  }

  const roles = parseRoles(row.roles);
  // A template saved from an envelope keeps no field ids. The editor needs
  // them to tell its fields apart; its first save stores them.
  const fields = parseFields(row.fields).map((field) => ({
    ...field,
    id: field.id ?? randomUUID(),
  }));

  return {
    fields,
    fieldsRevision: row.fieldsRevision,
    id: row.id,
    name: row.name,
    pages: await readTemplatePages(row, storageService),
    pdfUrl: `/api/templates/${encodeURIComponent(row.id)}/document`,
    roles,
  };
}

/**
 * Said when the roles were saved from a page that has fallen behind: the
 * template's roles or fields have been saved since it was opened.
 */
export const TEMPLATE_CHANGED_MESSAGE =
  "This template was changed somewhere else, so these signers were not saved. Reload the page to see the latest.";

const replaceTemplateRolesSchema = z.object({
  /**
   * The template's revision the page last saw. When it is given and the
   * roles or fields have been saved since, the save is refused, so a page
   * left open in another tab cannot take away a role added, or fields
   * placed, after it was opened. Left out, the save always goes through.
   */
  expectedRevision: z.number().int().min(0).optional(),
  roles: z
    .array(
      z.object({
        // Left out for a role added on this step.
        id: z.string().trim().min(1).max(64).optional(),
        kind: z.enum(recipientRoles).default("signer"),
        name: templateRoleNameSchema,
        // The step of the signing order; roles that share one sign at the
        // same time. Left out for all, they sign one after the other.
        step: z.number().int().positive().max(MAX_SIGNERS_CEILING).optional(),
      }),
    )
    .min(1, "Add at least one signer.")
    .max(MAX_SIGNERS_CEILING),
});

export type ReplaceTemplateRolesResult = {
  redirectPath: string;
  roles: TemplateRole[];
};

/**
 * Names the template's roles and sets their signing order. A role that is
 * kept keeps its fields. The fields of a role that is removed, or that now
 * approves instead of signing, are removed with it, as an approver has no
 * fields.
 */
export async function replaceTemplateRoles(
  userId: string,
  templateId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<ReplaceTemplateRolesResult> {
  const parsedInput = replaceTemplateRolesSchema.parse(input);
  const maxSigners = getMaxSignersPerEnvelope();

  if (parsedInput.roles.length > maxSigners) {
    throw new TemplateError(describeSignerLimit(maxSigners), 400);
  }

  let steps: number[];

  try {
    steps = normalizeSigningSteps(parsedInput.roles.map((role) => role.step));
  } catch (error) {
    if (error instanceof SigningStepError) {
      throw new TemplateError(error.message, 400);
    }

    throw error;
  }

  return withTransaction(async (tx) => {
    const row = await readEditableTemplate(userId, templateId, tx, {
      forUpdate: true,
    });

    if (!row) {
      throw new TemplateError("Template not found.", 404);
    }

    // Under the row's lock, so of two saves made from the same page state,
    // the second is refused instead of undoing the first.
    if (
      parsedInput.expectedRevision !== undefined &&
      parsedInput.expectedRevision !== row.fieldsRevision
    ) {
      throw new TemplateError(TEMPLATE_CHANGED_MESSAGE, 409);
    }

    const existingRoleIds = new Set(
      parseRoles(row.roles).map((role) => role.id),
    );

    if (
      parsedInput.roles.some(
        (role) => role.id !== undefined && !existingRoleIds.has(role.id),
      )
    ) {
      throw new TemplateError(
        "The signers of this template have changed. Reload the page and try again.",
        409,
      );
    }

    const roles = templateRolesSchema.parse(
      parsedInput.roles.map((role, index) => ({
        id: role.id ?? randomUUID(),
        kind: role.kind,
        name: role.name,
        step: steps[index],
      })),
    );
    const signingRoleIds = new Set(
      roles.filter((role) => role.kind !== "approver").map((role) => role.id),
    );
    const fields = parseFields(row.fields).filter((field) =>
      signingRoleIds.has(field.signerId),
    );

    await tx.query(
      `
        UPDATE templates
        SET roles = $1::jsonb,
            fields = $2::jsonb,
            fields_revision = fields_revision + 1,
            updated_at = $3
        WHERE id = $4 AND user_id = $5
      `,
      [
        JSON.stringify(roles),
        JSON.stringify(fields),
        Math.floor(Date.now() / 1000),
        templateId,
        userId,
      ],
    );

    return {
      redirectPath: `/templates/${encodeURIComponent(templateId)}/prepare`,
      roles,
    };
  }, database);
}

export type ReplaceTemplateFieldsResult = {
  fields: TemplateEditorField[];
  fieldsRevision: number;
  redirectPath: string;
  templateId: string;
  updatedAt: number;
};

/**
 * Saves the template's placed fields, as the field editor does for a
 * draft: the whole list at once, refused when the list has been saved
 * since the editor last saw it.
 */
export async function replaceTemplateFields(
  userId: string,
  templateId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<ReplaceTemplateFieldsResult> {
  const parsedInput = replaceFieldsSchema.parse(input);
  const updatedAt = Math.floor(Date.now() / 1000);
  const usedFieldIds = new Set<string>();
  const preparedFields = parsedInput.fields.map((field) => {
    const parsedField = fieldPlacementSchema.parse(field);
    const fieldId = parsedField.id ?? randomUUID();

    if (usedFieldIds.has(fieldId)) {
      throw new TemplateError("Each field must be unique.", 400);
    }

    usedFieldIds.add(fieldId);

    // A template belongs to no envelope.
    return { ...parsedField, envelopeId: undefined, id: fieldId };
  });

  return withTransaction(async (tx) => {
    const row = await readEditableTemplate(userId, templateId, tx, {
      forUpdate: true,
    });

    if (!row) {
      throw new TemplateError("Template not found.", 404);
    }

    // Under the row's lock, so of two saves made against the same list,
    // the second is refused instead of overwriting the first.
    if (
      parsedInput.expectedRevision !== undefined &&
      parsedInput.expectedRevision !== row.fieldsRevision
    ) {
      throw new TemplateError(FIELDS_CHANGED_MESSAGE, 409);
    }

    const roles = parseRoles(row.roles);
    const roleIds = new Set(roles.map((role) => role.id));
    const approverIds = new Set(
      roles.filter((role) => role.kind === "approver").map((role) => role.id),
    );

    for (const field of preparedFields) {
      if (field.page > row.pageCount) {
        throw new TemplateError(
          "Each field must be placed on an existing page in this document.",
          400,
        );
      }

      if (!roleIds.has(field.signerId)) {
        throw new TemplateError(
          "Each field must be assigned to a signer in this template.",
          400,
        );
      }

      if (approverIds.has(field.signerId)) {
        throw new TemplateError(
          "Approvers approve or reject the document and have no fields. Give the field to a signer.",
          400,
        );
      }
    }

    const fields = fieldPlacementListSchema.parse(preparedFields);
    const updated = await tx.query<{ fieldsRevision: number }>(
      `
        UPDATE templates
        SET fields = $1::jsonb,
            fields_revision = fields_revision + 1,
            updated_at = $2
        WHERE id = $3 AND user_id = $4
        RETURNING fields_revision AS "fieldsRevision"
      `,
      [JSON.stringify(fields), updatedAt, templateId, userId],
    );

    return {
      fields: preparedFields,
      fieldsRevision: updated.rows[0]?.fieldsRevision ?? 0,
      redirectPath: "/templates",
      templateId,
      updatedAt,
    };
  }, database);
}

/** The template's PDF, for its owner's field editor. */
export async function getTemplateDocumentForUser(
  userId: string,
  templateId: string,
  {
    database = getDb(),
    storageService = createStorageService(),
  }: TemplateEditingOptions = {},
): Promise<{ body: Uint8Array; fileName: string }> {
  const row = await readEditableTemplate(userId, templateId, database);

  if (!row) {
    throw new TemplateError("Template not found.", 404);
  }

  try {
    return {
      body: (await storageService.getObject(row.sourcePdfKey)).body,
      fileName: row.sourcePdfFilename,
    };
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError) {
      throw new TemplateError(UNUSABLE_TEMPLATE_MESSAGE, 409);
    }

    throw error;
  }
}
