import { z } from "zod";

import { nonEmptyStringSchema } from "./common.ts";

export const personalEnvelopeOrganizationIdSchema = z
  .uuid()
  .transform((id) => id.toLowerCase());

// PostgreSQL text cannot store a NUL character.
const envelopeOrganizationNameSchema = nonEmptyStringSchema.refine(
  (name) => !name.includes("\0"),
  "Names cannot contain a NUL character.",
);

export const personalEnvelopeFolderNameSchema =
  envelopeOrganizationNameSchema.max(80);
export const personalEnvelopeTagNameSchema =
  envelopeOrganizationNameSchema.max(40);

export const renamePersonalEnvelopeFolderSchema = z.object({
  name: personalEnvelopeFolderNameSchema,
});
export const renamePersonalEnvelopeTagSchema = z.object({
  name: personalEnvelopeTagNameSchema,
});

export const createPersonalEnvelopeFolderSchema =
  renamePersonalEnvelopeFolderSchema.extend({ kind: z.literal("folder") });
export const createPersonalEnvelopeTagSchema =
  renamePersonalEnvelopeTagSchema.extend({ kind: z.literal("tag") });
export const createEnvelopeOrganizationSchema = z.discriminatedUnion("kind", [
  createPersonalEnvelopeFolderSchema,
  createPersonalEnvelopeTagSchema,
]);

const envelopeTagIdsSchema = z
  .array(personalEnvelopeOrganizationIdSchema)
  .max(20)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    "Choose each tag only once.",
  );

export const setEnvelopeOrganizationSchema = z.object({
  folderId: personalEnvelopeOrganizationIdSchema.nullable(),
  tagIds: envelopeTagIdsSchema,
});

export const personalEnvelopeFolderSchema =
  renamePersonalEnvelopeFolderSchema.extend({
    id: personalEnvelopeOrganizationIdSchema,
  });
export const personalEnvelopeTagSchema = renamePersonalEnvelopeTagSchema.extend(
  {
    id: personalEnvelopeOrganizationIdSchema,
  },
);

export const envelopeOrganizationSchema = z.object({
  folder: personalEnvelopeFolderSchema.nullable(),
  tags: z.array(personalEnvelopeTagSchema).max(20),
});
export const envelopeOrganizationChoicesSchema = z.object({
  folders: z.array(personalEnvelopeFolderSchema),
  tags: z.array(personalEnvelopeTagSchema),
});
