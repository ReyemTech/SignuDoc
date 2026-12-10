import { randomUUID } from "node:crypto";

import type { ZodType } from "zod";

import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryMany,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import { envelopeViewerCondition } from "./envelope-access.ts";
import {
  createPersonalEnvelopeFolderSchema,
  createPersonalEnvelopeTagSchema,
  personalEnvelopeOrganizationIdSchema,
  renamePersonalEnvelopeFolderSchema,
  renamePersonalEnvelopeTagSchema,
  setEnvelopeOrganizationSchema,
} from "./schemas/envelope-organization.ts";

type PersonalEnvelopeLabel = { id: string; name: string };

export type PersonalEnvelopeFolder = PersonalEnvelopeLabel;
export type PersonalEnvelopeTag = PersonalEnvelopeLabel;
export type EnvelopeOrganization = {
  folder: PersonalEnvelopeFolder | null;
  tags: readonly PersonalEnvelopeTag[];
};

export class EnvelopeOrganizationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "EnvelopeOrganizationError";
    this.statusCode = statusCode;
  }
}

const MAX_LABELS_PER_COLLECTION = 100;
const labelTables = {
  folder: "personal_envelope_folders",
  tag: "personal_envelope_tags",
} as const;
type LabelKind = keyof typeof labelTables;

function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new EnvelopeOrganizationError(
      parsed.error.issues[0]?.message ?? "Check what you entered.",
      400,
    );
  }
  return parsed.data;
}

function missingLabel(kind: LabelKind) {
  return new EnvelopeOrganizationError(`That ${kind} could not be found.`, 404);
}

function rethrowLabelWriteError(error: unknown, kind: LabelKind): never {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505"
  ) {
    throw new EnvelopeOrganizationError(
      `You already have a ${kind} with that name.`,
      409,
    );
  }
  throw error;
}

/**
 * Serialize a viewer's collection creates and assignment replacements.
 * Counting, or replacing the two sets of assignments, then sees the last
 * committed change before it proceeds.
 */
async function lockOrganization(userId: string, database: DbExecutor) {
  await database.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 43))",
    [userId],
  );
}

export async function listEnvelopeOrganizationForUser(
  userId: string,
  database: DbExecutor = getDb(),
): Promise<{ folders: PersonalEnvelopeFolder[]; tags: PersonalEnvelopeTag[] }> {
  const [folders, tags] = await Promise.all([
    queryMany<PersonalEnvelopeFolder>(
      database,
      `SELECT id, name FROM personal_envelope_folders
       WHERE user_id = $1 ORDER BY lower(name), id`,
      [userId],
    ),
    queryMany<PersonalEnvelopeTag>(
      database,
      `SELECT id, name FROM personal_envelope_tags
       WHERE user_id = $1 ORDER BY lower(name), id`,
      [userId],
    ),
  ]);
  return { folders, tags };
}

async function createLabel(
  userId: string,
  kind: LabelKind,
  name: string,
  database: DbPool,
): Promise<PersonalEnvelopeLabel> {
  const id = randomUUID();
  const table = labelTables[kind];

  try {
    await withTransaction(async (tx) => {
      await lockOrganization(userId, tx);
      const existing = await queryOne<{ total: number }>(
        tx,
        `SELECT count(*)::int AS total FROM ${table} WHERE user_id = $1`,
        [userId],
      );
      if ((existing?.total ?? 0) >= MAX_LABELS_PER_COLLECTION) {
        throw new EnvelopeOrganizationError(
          `You can keep up to ${MAX_LABELS_PER_COLLECTION} ${kind}s. Delete one to create another.`,
          409,
        );
      }

      await tx.query(
        `INSERT INTO ${table} (user_id, id, name) VALUES ($1, $2, $3)`,
        [userId, id, name],
      );
    }, database);
  } catch (error) {
    rethrowLabelWriteError(error, kind);
  }
  return { id, name };
}

async function renameLabel(
  userId: string,
  kind: LabelKind,
  labelId: string,
  name: string,
  database: DbPool,
): Promise<PersonalEnvelopeLabel> {
  const id = parseInput(personalEnvelopeOrganizationIdSchema, labelId);
  try {
    const label = await queryOne<PersonalEnvelopeLabel>(
      database,
      `UPDATE ${labelTables[kind]} SET name = $3
       WHERE user_id = $1 AND id = $2 RETURNING id, name`,
      [userId, id, name],
    );
    if (!label) {
      throw missingLabel(kind);
    }
    return label;
  } catch (error) {
    rethrowLabelWriteError(error, kind);
  }
}

async function deleteLabel(
  userId: string,
  kind: LabelKind,
  labelId: string,
  database: DbPool,
): Promise<void> {
  const id = parseInput(personalEnvelopeOrganizationIdSchema, labelId);
  const deleted = await database.query(
    `DELETE FROM ${labelTables[kind]} WHERE user_id = $1 AND id = $2`,
    [userId, id],
  );
  if (!deleted.rowCount) {
    throw missingLabel(kind);
  }
}

export async function createPersonalEnvelopeFolder(
  userId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<PersonalEnvelopeFolder> {
  const { name } = parseInput(createPersonalEnvelopeFolderSchema, input);
  return createLabel(userId, "folder", name, database);
}

export async function renamePersonalEnvelopeFolder(
  userId: string,
  folderId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<PersonalEnvelopeFolder> {
  const { name } = parseInput(renamePersonalEnvelopeFolderSchema, input);
  return renameLabel(userId, "folder", folderId, name, database);
}

export async function deletePersonalEnvelopeFolder(
  userId: string,
  folderId: string,
  database: DbPool = getDb(),
): Promise<void> {
  return deleteLabel(userId, "folder", folderId, database);
}

export async function createPersonalEnvelopeTag(
  userId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<PersonalEnvelopeTag> {
  const { name } = parseInput(createPersonalEnvelopeTagSchema, input);
  return createLabel(userId, "tag", name, database);
}

export async function renamePersonalEnvelopeTag(
  userId: string,
  tagId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<PersonalEnvelopeTag> {
  const { name } = parseInput(renamePersonalEnvelopeTagSchema, input);
  return renameLabel(userId, "tag", tagId, name, database);
}

export async function deletePersonalEnvelopeTag(
  userId: string,
  tagId: string,
  database: DbPool = getDb(),
): Promise<void> {
  return deleteLabel(userId, "tag", tagId, database);
}

export async function setEnvelopeOrganization(
  viewerUserId: string,
  envelopeId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<void> {
  const { folderId, tagIds } = parseInput(setEnvelopeOrganizationSchema, input);

  await withTransaction(async (tx) => {
    await lockOrganization(viewerUserId, tx);
    const envelope = await queryOne<{ id: string }>(
      tx,
      `SELECT e.id FROM envelopes e
       WHERE e.id = $2 AND ${envelopeViewerCondition("$1", "e")}
       FOR KEY SHARE OF e`,
      [viewerUserId, envelopeId],
    );
    if (!envelope) {
      throw new EnvelopeOrganizationError(
        "That envelope could not be found.",
        404,
      );
    }

    // Hold the selected labels through insertion so concurrent deletion
    // waits or is observed as a missing label.
    if (folderId !== null) {
      const folder = await queryOne(
        tx,
        `SELECT id FROM personal_envelope_folders
         WHERE user_id = $1 AND id = $2 FOR KEY SHARE`,
        [viewerUserId, folderId],
      );
      if (!folder) {
        throw missingLabel("folder");
      }
    }
    if (tagIds.length > 0) {
      const tags = await queryMany(
        tx,
        `SELECT id FROM personal_envelope_tags
         WHERE user_id = $1 AND id = ANY($2::text[]) FOR KEY SHARE`,
        [viewerUserId, tagIds],
      );
      if (tags.length !== tagIds.length) {
        throw missingLabel("tag");
      }
    }

    await tx.query(
      `DELETE FROM personal_envelope_folder_assignments
       WHERE user_id = $1 AND envelope_id = $2`,
      [viewerUserId, envelopeId],
    );
    await tx.query(
      `DELETE FROM personal_envelope_tag_assignments
       WHERE user_id = $1 AND envelope_id = $2`,
      [viewerUserId, envelopeId],
    );
    if (folderId !== null) {
      await tx.query(
        `INSERT INTO personal_envelope_folder_assignments (user_id, envelope_id, folder_id)
         VALUES ($1, $2, $3)`,
        [viewerUserId, envelopeId, folderId],
      );
    }
    if (tagIds.length > 0) {
      await tx.query(
        `INSERT INTO personal_envelope_tag_assignments (user_id, envelope_id, tag_id)
         SELECT $1, $2, unnest($3::text[])`,
        [viewerUserId, envelopeId, tagIds],
      );
    }
  }, database);
}

export async function getEnvelopeOrganizationForEnvelopes(
  viewerUserId: string,
  envelopeIds: readonly string[],
  database: DbExecutor = getDb(),
): Promise<Map<string, EnvelopeOrganization>> {
  if (envelopeIds.length === 0) {
    return new Map();
  }

  const rows = await queryMany<EnvelopeOrganization & { envelopeId: string }>(
    database,
    `
      SELECT
        e.id AS "envelopeId",
        CASE WHEN f.id IS NOT NULL THEN jsonb_build_object('id', f.id, 'name', f.name) END AS folder,
        COALESCE(
          (
            SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) ORDER BY lower(t.name), t.id)
            FROM personal_envelope_tag_assignments a
            JOIN personal_envelope_tags t ON t.user_id = a.user_id AND t.id = a.tag_id
            WHERE a.envelope_id = e.id AND a.user_id = $1
          ),
          '[]'::jsonb
        ) AS tags
      FROM envelopes e
      LEFT JOIN personal_envelope_folder_assignments a ON a.envelope_id = e.id AND a.user_id = $1
      LEFT JOIN personal_envelope_folders f ON f.user_id = a.user_id AND f.id = a.folder_id
      WHERE e.id = ANY($2::text[]) AND ${envelopeViewerCondition("$1", "e")}
    `,
    [viewerUserId, envelopeIds],
  );
  return new Map(
    rows.map(({ envelopeId, folder, tags }) => [envelopeId, { folder, tags }]),
  );
}
