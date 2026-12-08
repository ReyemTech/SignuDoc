import { z } from "zod";

import { idSchema, nonEmptyStringSchema } from "./common.ts";

export const pdfSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const envelopeDocumentSchema = z.object({
  id: idSchema,
  envelopeId: idSchema,
  displayOrder: z.number().int().positive(),
  sourcePdfKey: nonEmptyStringSchema,
  sourcePdfFilename: nonEmptyStringSchema.max(255),
  sourcePdfSizeBytes: z.number().int().positive(),
  pageCount: z.number().int().positive(),
  sourcePdfHash: pdfSha256Schema,
  signedPdfKey: nonEmptyStringSchema.nullable(),
  signedPdfSha256: pdfSha256Schema.nullable(),
  providerRevisionKey: nonEmptyStringSchema.nullable(),
  providerRevisionSha256: pdfSha256Schema.nullable(),
});

export const envelopeDocumentPageSchema = z.object({
  documentId: idSchema,
  pageNumber: z.number().int().positive(),
  widthPt: z.number().positive(),
  heightPt: z.number().positive(),
});

export type EnvelopeDocumentRecord = z.infer<typeof envelopeDocumentSchema>;
export type EnvelopeDocumentPageRecord = z.infer<
  typeof envelopeDocumentPageSchema
>;
