import { z } from "zod";
import { LOGO_CONTENT_TYPES, MAX_LOGO_BYTES } from "../branding.ts";
import {
  envelopeRecordSchema,
  envelopePageSchema,
  auditEventRecordSchema,
} from "../schemas/envelope.ts";
import { envelopeDocumentSchema } from "../schemas/envelope-document.ts";
import { fieldRecordSchema } from "../schemas/field.ts";
import { signerRecordSchema, copyRecipientSchema } from "../schemas/signer.ts";
import {
  emailSchema,
  idSchema,
  unixTimestampSchema,
} from "../schemas/common.ts";

const objectHash = z.object({
  key: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const common = z.object({
  publicVerificationToken: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
  generatedAt: unixTimestampSchema,
  envelope: envelopeRecordSchema.extend({ status: z.literal("sent") }),
  fields: z.array(fieldRecordSchema),
  signers: z
    .array(
      signerRecordSchema
        .omit({
          accessCode: true,
          signingTokenHash: true,
          signingTokenExpiresAt: true,
        })
        .extend({
          id: idSchema,
          status: z.enum(["signed", "reviewed"]),
        }),
    )
    .min(1),
  copyRecipients: z.array(copyRecipientSchema.extend({ id: idSchema })),
  pages: z.array(envelopePageSchema),
  auditEvents: z.array(auditEventRecordSchema),
  images: z.array(objectHash),
  sender: z.object({ email: emailSchema, name: z.string().nullable() }),
});
const legacy = common.extend({
  version: z.literal(1),
  revision: objectHash.nullable(),
});
const packet = common.extend({
  version: z.literal(2),
  publicVerificationToken: common.shape.publicVerificationToken.unwrap(),
  verificationOrigin: z.url({ protocol: /^https?$/ }),
  branding: z.object({
    hosted: z.boolean(),
    organizationName: z.string().nullable(),
    productName: z.string(),
    brandColor: z.string().nullable(),
    contactUrl: z.string().nullable(),
    logoUrl: z.string().nullable(),
    privacyUrl: z.string().nullable(),
    signupAvailable: z.boolean(),
    supportAddress: z.string().nullable(),
    termsUrl: z.string().nullable(),
  }),
  brandLogo: z
    .object({
      base64: z.base64().max(4 * Math.ceil(MAX_LOGO_BYTES / 3)),
      contentType: z.enum(LOGO_CONTENT_TYPES),
      version: z.string(),
    })
    .nullable(),
  documents: z.array(envelopeDocumentSchema).min(1),
  images: z.array(
    objectHash.extend({ documentId: idSchema, fieldId: idSchema }),
  ),
});

export const finalizationPayload = z
  .discriminatedUnion("version", [legacy, packet])
  .refine((payload) => {
    const { envelope, signers, fields, pages, auditEvents, images } = payload;
    const signerIds = new Set(signers.map((s) => s.id));
    const imageKeys = new Set(
      fields.flatMap((f) => (f.imageKey ? [f.imageKey] : [])),
    );
    if (
      !signers.every((s) => s.envelopeId === envelope.id) ||
      !fields.every(
        (f) => f.envelopeId === envelope.id && signerIds.has(f.signerId),
      ) ||
      !pages.every((p) => p.envelopeId === envelope.id) ||
      !auditEvents.every((e) => e.envelopeId === envelope.id) ||
      imageKeys.size !== images.length ||
      new Set(images.map((i) => i.key)).size !== images.length ||
      !images.every((i) => imageKeys.has(i.key))
    )
      return false;

    const simple = (envelope.signatureLevel ?? "simple") === "simple";
    if (payload.version === 1) {
      return simple
        ? payload.revision === null
        : payload.revision !== null &&
            payload.revision.key === envelope.revisionKey &&
            payload.revision.sha256 === envelope.revisionSha256;
    }
    const docs = new Map(payload.documents.map((doc) => [doc.id, doc]));
    const fieldsById = new Map(fields.map((f) => [f.id, f]));
    if (
      fieldsById.size !== fields.length ||
      signerIds.size !== signers.length ||
      !payload.images.every((image) => {
        const field = fieldsById.get(image.fieldId);
        return (
          field?.documentId === image.documentId && field.imageKey === image.key
        );
      }) ||
      fields.filter((field) => field.imageKey).length !== images.length
    )
      return false;
    const keys = new Set<string>();
    for (const [index, doc] of payload.documents.entries()) {
      if (
        doc.envelopeId !== envelope.id ||
        !/^[A-Za-z0-9_-]+$/.test(doc.id) ||
        (index &&
          doc.displayOrder <= payload.documents[index - 1].displayOrder) ||
        (doc.providerRevisionKey === null) !==
          (doc.providerRevisionSha256 === null) ||
        (simple && doc.providerRevisionKey !== null) ||
        (!simple &&
          fields.some((f) => f.documentId === doc.id && f.required) &&
          !doc.providerRevisionKey)
      )
        return false;
      for (const key of [doc.sourcePdfKey, doc.providerRevisionKey]) {
        if (!key) continue;
        if (keys.has(key) || imageKeys.has(key)) return false;
        keys.add(key);
      }
    }
    return (
      docs.size === payload.documents.length &&
      new Set(
        pages.map((page) => JSON.stringify([page.documentId, page.pageNumber])),
      ).size === pages.length &&
      fields.every(
        (f) =>
          f.documentId && f.page <= (docs.get(f.documentId)?.pageCount ?? 0),
      ) &&
      pages.every(
        (p) =>
          p.documentId &&
          p.pageNumber <= (docs.get(p.documentId)?.pageCount ?? 0),
      )
    );
  }, "Finalization inputs must match their accepted envelope and document.");

export function finalizationDocuments(
  payload: z.infer<typeof finalizationPayload>,
  legacyDocumentId?: string,
) {
  if (payload.version === 2) return payload.documents;
  const { envelope, revision } = payload;
  return [
    {
      id: legacyDocumentId ?? envelope.id,
      envelopeId: envelope.id,
      displayOrder: 1,
      sourcePdfKey: envelope.sourcePdfKey,
      sourcePdfFilename: envelope.sourcePdfFilename,
      sourcePdfSizeBytes: envelope.sourcePdfSizeBytes,
      pageCount: envelope.pageCount,
      sourcePdfHash: envelope.sourcePdfHash,
      signedPdfKey: null,
      signedPdfSha256: null,
      providerRevisionKey: revision?.key ?? null,
      providerRevisionSha256: revision?.sha256 ?? null,
    },
  ];
}
