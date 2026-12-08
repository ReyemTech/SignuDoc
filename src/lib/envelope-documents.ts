import { queryOne, queryMany, type DbExecutor } from "./db/connection.ts";
import {
  envelopeDocumentSchema,
  type EnvelopeDocumentRecord,
} from "./schemas/envelope-document.ts";

export async function listEnvelopeDocuments(
  database: DbExecutor,
  envelopeId: string,
): Promise<EnvelopeDocumentRecord[]> {
  const rows = await queryMany(
    database,
    `
    select id, envelope_id as "envelopeId", display_order as "displayOrder",
      source_pdf_key as "sourcePdfKey", source_pdf_filename as "sourcePdfFilename",
      source_pdf_size_bytes as "sourcePdfSizeBytes", page_count as "pageCount",
      source_pdf_hash as "sourcePdfHash", signed_pdf_key as "signedPdfKey",
      signed_pdf_sha256 as "signedPdfSha256", provider_revision_key as "providerRevisionKey",
      provider_revision_sha256 as "providerRevisionSha256"
    from envelope_documents where envelope_id = $1 order by display_order
  `,
    [envelopeId],
  );
  return rows.map((row) => envelopeDocumentSchema.parse(row));
}

export function documentPreview(
  doc: Pick<
    EnvelopeDocumentRecord,
    | "id"
    | "envelopeId"
    | "sourcePdfFilename"
    | "pageCount"
    | "sourcePdfSizeBytes"
  >,
  audience: "browser" | "api",
) {
  const envelope = encodeURIComponent(doc.envelopeId);
  const id = encodeURIComponent(doc.id);
  return {
    id: doc.id,
    filename: doc.sourcePdfFilename,
    pageCount: doc.pageCount,
    sizeBytes: doc.sourcePdfSizeBytes,
    sourcePreviewUrl:
      audience === "api"
        ? `/api/v1/envelopes/${envelope}/files/original?documentId=${id}`
        : `/api/envelopes/${envelope}/document?documentId=${id}`,
  };
}

export async function getOwnedSourcePreview(
  database: DbExecutor,
  userId: string,
  envelopeId: string,
  documentId: string | null,
  apiKeyId?: string,
) {
  return queryOne<{
    key: string;
    fileName: string;
    contentType: string;
    sourcePdfSha256: string;
  }>(
    database,
    `select d.source_pdf_key as key, d.source_pdf_filename as "fileName", 'application/pdf' as "contentType",
     d.source_pdf_hash as "sourcePdfSha256" from envelope_documents d join envelopes e on e.id=d.envelope_id
     where e.user_id=$1 and e.id=$2 and (case when $3::text is null then d.display_order=1 else d.id=$3 end) and ($4::text is null or e.api_key_id=$4)`,
    [userId, envelopeId, documentId, apiKeyId ?? null],
  );
}

type StoredHash = { key: string; sha256: string };
export type DocumentOutput = {
  signedPdf: StoredHash;
  certificate: StoredHash;
  recipientCertificate: StoredHash;
};

/** Called under the envelope lock, in the transaction that publishes completion. */
export async function publishDocumentOutput(
  tx: DbExecutor,
  envelopeId: string,
  documentId: string,
  output: DocumentOutput,
) {
  const saved = await tx.query(
    `UPDATE envelope_documents SET signed_pdf_key=$3,signed_pdf_sha256=$4,
    evidence_key=$5,evidence_sha256=$6,recipient_evidence_sha256=$7 WHERE envelope_id=$1 AND id=$2`,
    [
      envelopeId,
      documentId,
      output.signedPdf.key,
      output.signedPdf.sha256,
      output.certificate.key,
      output.certificate.sha256,
      output.recipientCertificate.sha256,
    ],
  );
  if (saved.rowCount !== 1)
    throw new Error("Finalization document no longer exists.");
}
