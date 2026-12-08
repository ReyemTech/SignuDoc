import { createHash, randomUUID } from "node:crypto";
import type { DbExecutor } from "./connection.ts";
import type { StorageService } from "../services/storage.ts";

/** A second document with its own page, source, outputs and provider revision. */
export async function addDocumentArtifacts(
  database: DbExecutor,
  storage: StorageService,
  envelopeId: string,
  userId: string,
  body = new Uint8Array([1, 2, 3]),
) {
  const id = randomUUID();
  const folder = `users/${userId}/envelopes/${envelopeId}/documents/${id}`;
  const source = `${folder}/original.pdf`;
  const signed = `${folder}/final.pdf`;
  const evidence = `${folder}/certificates/internal.pdf`;
  const recipient = `${folder}/certificates/recipient.pdf`;
  const thumbnail = `${folder}/thumbnail.jpg`;
  const revision = `${folder}/revision.pdf`;
  const keys = [source, thumbnail, revision, signed, evidence, recipient];
  const hash = createHash("sha256").update(body).digest("hex");
  await database.query(
    `insert into envelope_documents (id,envelope_id,display_order,source_pdf_key,source_pdf_filename,
      source_pdf_size_bytes,page_count,source_pdf_hash,signed_pdf_key,signed_pdf_sha256,
      evidence_key,evidence_sha256,recipient_evidence_sha256,provider_revision_key,provider_revision_sha256)
      values ($1,$2,2,$3,'addendum.pdf',$4,1,$5,$6,$5,$7,$5,$5,$8,$5)`,
    [id, envelopeId, source, body.length, hash, signed, evidence, revision],
  );
  await database.query(
    `insert into envelope_pages(id,envelope_id,document_id,page_number,width_pt,height_pt)
      values ($1,$2,$3,1,450,650)`,
    [randomUUID(), envelopeId, id],
  );
  for (const key of keys)
    await storage.putObject({
      key,
      body,
      contentType: "application/octet-stream",
    });
  return { id, source, signed, evidence, thumbnail, revision, keys };
}
