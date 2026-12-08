-- Public fingerprint lookup can start with a document or a legacy envelope.
create index envelope_documents_signed_sha256 on public.envelope_documents(signed_pdf_sha256) where signed_pdf_sha256 is not null;
create index envelope_documents_evidence_sha256 on public.envelope_documents(evidence_sha256) where evidence_sha256 is not null;
create index envelope_documents_recipient_sha256 on public.envelope_documents(recipient_evidence_sha256) where recipient_evidence_sha256 is not null;
