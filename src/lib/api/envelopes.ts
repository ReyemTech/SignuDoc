import { z } from "zod";

import type { ApiKeyScope } from "../api-keys.ts";
import { getDb, type DbExecutor, type DbPool } from "../db/connection.ts";
import {
  createDraftEnvelope,
  type DraftPdfSource,
  deleteDraftEnvelope,
  EnvelopeMutationError,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
} from "../envelopes.ts";
import {
  emailSchema,
  envelopeTitleSchema,
  nameSchema,
} from "../schemas/common.ts";
import {
  deadlineDaysSchema,
  reminderIntervalDaysSchema,
} from "../schemas/envelope.ts";
import { fieldTypeSchema } from "../schemas/field.ts";
import { dateFormats } from "../signing-date.ts";
import {
  MAX_COPY_RECIPIENTS_PER_ENVELOPE,
  MAX_SIGNERS_CEILING,
  signatureMeanings,
} from "../types/domain.ts";

// Envelopes as the public API sees them: one shape, ApiEnvelope, returned by
// every endpoint (and, later, carried by webhooks), and the one-call create.
// Everything that changes an envelope goes through the same functions the
// web app uses, so the same rules apply.

export const MAX_API_METADATA_BYTES = 2048;
export const MAX_API_FIELDS = 500;

export {
  apiListQuerySchema,
  decodeCursor,
  encodeCursor,
  getApiEnvelope,
  listApiEnvelopeEvents,
  listApiEnvelopes,
  toApiEnvelope,
  type ApiEnvelope,
  type ApiSigner,
} from "./envelope-view.ts";
import { getApiEnvelope, type ApiEnvelope } from "./envelope-view.ts";

const refSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9._:-]+$/,
    "Use letters, digits, '.', '_', ':' or '-' in a ref.",
  );

export const apiMetadataSchema = z
  .record(z.string(), z.unknown())
  .refine(
    (value) =>
      Buffer.byteLength(JSON.stringify(value), "utf8") <=
      MAX_API_METADATA_BYTES,
    {
      message: `Metadata must be at most ${String(MAX_API_METADATA_BYTES)} bytes of JSON.`,
    },
  );

export const apiSendOptionsSchema = z.object({
  delivery: z.enum(["email", "embedded"]).optional(),
  expiresInDays: deadlineDaysSchema.optional(),
  permittedUseConfirmed: z.literal(true, {
    message:
      "Set permittedUseConfirmed to true to confirm the envelope is an ordinary business agreement (see /electronic-signatures on your install).",
  }),
  reminderIntervalDays: reminderIntervalDaysSchema.optional(),
  signatureLevel: z.enum(["simple", "advanced", "qualified"]).optional(),
});

export const apiSignerSchema = z.object({
  accessCode: z.string().trim().min(4).max(64).optional(),
  email: emailSchema,
  name: nameSchema,
  ref: refSchema,
  requireEmailCode: z.boolean().optional(),
  signatureMeaning: z.enum(signatureMeanings).optional(),
  // The step of the signing order, as in the web app: signers who share a
  // step sign at the same time. Given for every signer or for none; left
  // out, they sign one after the other in the order of the list.
  step: z.number().int().positive().max(MAX_SIGNERS_CEILING).optional(),
});

export const apiCopyRecipientSchema = z.object({
  email: emailSchema,
  name: nameSchema,
});

export const apiFieldSchema = z.object({
  documentId: z
    .string()
    .optional()
    .describe(
      "For a collection, use the uploadId of the document containing this page.",
    ),
  dateFormat: z.enum(dateFormats).optional(),
  groupId: z.string().trim().min(1).max(64).optional(),
  height: z
    .number()
    .finite()
    .gt(0)
    .max(1)
    .describe("Normalized fraction of the page height, from 0 to 1."),
  label: z.string().trim().max(120).optional(),
  options: z.array(z.string()).optional(),
  page: z.number().int().positive(),
  required: z.boolean().optional(),
  signer: refSchema,
  type: fieldTypeSchema,
  width: z
    .number()
    .finite()
    .gt(0)
    .max(1)
    .describe("Normalized fraction of the page width, from 0 to 1."),
  x: z
    .number()
    .finite()
    .min(0)
    .max(1)
    .describe(
      "Normalized horizontal position from 0 to 1, measured from the page's left edge.",
    ),
  y: z
    .number()
    .finite()
    .min(0)
    .max(1)
    .describe(
      "Normalized vertical position from 0 to 1, measured from the page's top edge.",
    ),
});

// Postgres can't store a NUL character in text or JSON, so a request that
// carries one is refused here rather than failing as a server error.
function findNulCharacter(
  value: unknown,
  path: (string | number)[] = [],
): (string | number)[] | null {
  if (typeof value === "string") {
    return value.includes("\u0000") ? path : null;
  }

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findNulCharacter(item, [...path, index]);

      if (found) {
        return found;
      }
    }
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      const found = key.includes("\u0000")
        ? [...path, key]
        : findNulCharacter(item, [...path, key]);

      if (found) {
        return found;
      }
    }
  }

  return null;
}

export function refuseNulCharacters(value: unknown, ctx: z.RefinementCtx) {
  const path = findNulCharacter(value);

  if (path) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Text can't contain a NUL character (\\u0000).",
      path,
    });
  }
}

export const apiCreateEnvelopeSchema = z
  .object({
    copyRecipients: z
      .array(apiCopyRecipientSchema)
      .max(MAX_COPY_RECIPIENTS_PER_ENVELOPE)
      .optional(),
    documents: z
      .array(
        z
          .object({
            filename: z.string().trim().min(1).max(255),
            uploadId: z.string().uuid(),
          })
          .strict(),
      )
      .min(1)
      .optional(),
    fields: z.array(apiFieldSchema).min(1).max(MAX_API_FIELDS),
    metadata: apiMetadataSchema.optional(),
    send: apiSendOptionsSchema.optional(),
    // The install's own limit, MAX_SIGNERS_PER_ENVELOPE, is checked when
    // the signers are saved, as in the web app.
    signers: z.array(apiSignerSchema).min(1).max(MAX_SIGNERS_CEILING),
    title: envelopeTitleSchema,
  })
  .superRefine((value, ctx) => {
    refuseNulCharacters(value, ctx);

    const refs = new Set<string>();

    for (const [index, signer] of value.signers.entries()) {
      if (refs.has(signer.ref)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Each signer needs its own ref.",
          path: ["signers", index, "ref"],
        });
      }

      refs.add(signer.ref);
    }

    const documentIds = new Set(value.documents?.map((doc) => doc.uploadId));
    if (value.documents && documentIds.size !== value.documents.length) {
      ctx.addIssue({
        code: "custom",
        path: ["documents"],
        message: "Each document needs a distinct uploadId.",
      });
    }
    for (const [index, field] of value.fields.entries()) {
      if (
        (field.documentId !== undefined &&
          !documentIds.has(field.documentId)) ||
        (documentIds.size > 1 && !field.documentId)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["fields", index, "documentId"],
          message: "Use the uploadId of a document in this envelope.",
        });
      }
      if (!refs.has(field.signer)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `No signer has the ref "${field.signer}".`,
          path: ["fields", index, "signer"],
        });
      }
    }
  });

export type ApiCreateEnvelopeInput = z.infer<typeof apiCreateEnvelopeSchema>;
export type ApiSendOptions = z.infer<typeof apiSendOptionsSchema>;

export type ApiActor = {
  apiKeyId: string;
  email: string;
  ipAddress: string | null;
  name: string;
  scope: ApiKeyScope;
  userAgent: string | null;
  userId: string;
};

/** The first message of a zod error, with where it was. */
export function describeZodError(error: z.ZodError): string {
  const issue = error.issues[0];

  if (!issue) {
    return "The request is not valid.";
  }

  const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";

  return `${where}${issue.message}`;
}

export async function sendEnvelopeForApi(
  actor: ApiActor,
  envelopeId: string,
  options: ApiSendOptions,
  database: DbPool = getDb(),
) {
  if (actor.scope === "prepare") {
    throw new EnvelopeMutationError(
      "A prepare key cannot send envelopes. Review and send this draft in the dashboard.",
      403,
    );
  }

  await sendDraftEnvelope(
    actor.userId,
    envelopeId,
    {
      apiKeyId: actor.apiKeyId,
      delivery: options.delivery,
      expiresInDays: options.expiresInDays,
      ipAddress: actor.ipAddress,
      reminderIntervalDays: options.reminderIntervalDays,
      senderEmail: actor.email,
      senderName: actor.name.trim() ? actor.name : actor.email,
      signatureLevel: options.signatureLevel,
      userAgent: actor.userAgent,
    },
    { database },
  );
}

export function resolveApiFieldDocuments(
  fields: { documentId?: string; page: number }[],
  documents: { id: string; pageCount: number }[],
  references?: { uploadId: string }[],
): string[] {
  if (references && references.length !== documents.length) {
    throw new EnvelopeMutationError(
      "The number of uploads must match the documents.",
      400,
    );
  }
  const byRef = new Map(
    references?.map((ref, i) => [ref.uploadId, documents[i]]),
  );
  return fields.map((field, index) => {
    const document = field.documentId
      ? byRef.get(field.documentId)
      : documents.length === 1
        ? documents[0]
        : undefined;
    if (!document)
      throw new EnvelopeMutationError(
        `fields.${index}.documentId: choose a document in this envelope.`,
        400,
      );
    if (field.page > document.pageCount)
      throw new EnvelopeMutationError(
        `fields.${index}.page: the document has ${document.pageCount} page(s).`,
        400,
      );
    return document.id;
  });
}

/**
 * Creates a draft with its signers, copy recipients and fields, and sends it
 * if asked. Either all of it happens or none of it does: a draft that cannot
 * be completed (a field off its page, a send the install refuses) is deleted
 * again before the error is returned.
 */
export async function createEnvelopeForApi(
  actor: ApiActor,
  input: ApiCreateEnvelopeInput,
  sourcePdf: DraftPdfSource | DraftPdfSource[],
  database: DbPool = getDb(),
  options: {
    /** Called once the envelope is made, and sent if asked, for good. */
    onCreated?: (envelopeId: string) => Promise<void>;
  } = {},
): Promise<ApiEnvelope> {
  const documents = Array.isArray(sourcePdf) ? sourcePdf : [sourcePdf];
  const draft = await createDraftEnvelope(
    actor.userId,
    {
      documents,
      title: input.title,
    },
    { database },
  );
  const envelopeId = draft.envelope.id;

  try {
    const documentIds = resolveApiFieldDocuments(
      input.fields,
      draft.documents,
      input.documents,
    );
    const signers = await replaceDraftEnvelopeSigners(
      actor.userId,
      envelopeId,
      {
        copyRecipients: input.copyRecipients ?? [],
        signers: input.signers.map((signer, index) => ({
          accessCode: signer.accessCode,
          email: signer.email,
          name: signer.name,
          requireEmailCode: signer.requireEmailCode,
          signatureMeaning: signer.signatureMeaning,
          signingStep: signer.step,
          signOrder: index + 1,
        })),
      },
      database,
    );
    // Matched by place in the list, which the save keeps as the signing
    // order: two signers may share an email address.
    const idBySignOrder = new Map(
      signers.signers.map((signer) => [signer.signOrder, signer.id]),
    );
    const idByRef = new Map<string, string>();

    for (const [index, signer] of input.signers.entries()) {
      const id = idBySignOrder.get(index + 1);

      if (!id) {
        throw new Error("A signer that was just saved could not be found.");
      }

      idByRef.set(signer.ref, id);
      await database.query(
        `UPDATE signers SET api_ref = $1 WHERE id = $2 AND envelope_id = $3`,
        [signer.ref, id, envelopeId],
      );
    }

    await replaceDraftEnvelopeFields(
      actor.userId,
      envelopeId,
      {
        fields: input.fields.map((field, i) => ({
          documentId: documentIds[i],
          dateFormat: field.dateFormat,
          groupId: field.groupId,
          height: field.height,
          label: field.label,
          options: field.options,
          page: field.page,
          required: field.required ?? true,
          signerId: idByRef.get(field.signer),
          type: field.type,
          width: field.width,
          x: field.x,
          y: field.y,
        })),
      },
      database,
    );
    await database.query(
      `UPDATE envelopes SET api_key_id = $1, api_metadata = $2 WHERE id = $3`,
      [actor.apiKeyId, input.metadata ?? null, envelopeId],
    );

    if (input.send) {
      await sendEnvelopeForApi(actor, envelopeId, input.send, database);
    }
  } catch (error) {
    await deleteDraftEnvelope(actor.userId, envelopeId, {
      database,
      releaseReservations: documents.flatMap((doc) =>
        doc.reservation ? [doc.reservation] : [],
      ),
    }).catch((cleanupError: unknown) => {
      console.error(
        `Deleting the API draft ${envelopeId} after a failed create failed:`,
        cleanupError,
      );
    });
    throw error;
  }

  await options.onCreated?.(envelopeId);

  const envelope = await getApiEnvelope(actor.userId, envelopeId, database);

  if (!envelope) {
    throw new Error(
      "An envelope that was just created could not be read back.",
    );
  }

  return envelope;
}

/** Sets what an envelope made from a template keeps for the API. */
export async function markEnvelopeAsApiMade(
  envelopeId: string,
  apiKeyId: string,
  metadata: Record<string, unknown> | null,
  database: DbExecutor = getDb(),
) {
  await database.query(
    `UPDATE envelopes SET api_key_id = $1, api_metadata = $2 WHERE id = $3`,
    [apiKeyId, metadata, envelopeId],
  );
}
