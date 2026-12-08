-- Keep legacy envelope writes, including old-pod completion during rollout,
-- in the same transaction as the sole document's certificate pointers.
lock table public.envelopes in share row exclusive mode;

create or replace function public.signudoc_mirror_legacy_document() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    -- A restored packet can start at any positive display order.
    if exists (select 1 from public.envelope_documents where envelope_id = new.id) then
      return new;
    end if;
    insert into public.envelope_documents (
      id, envelope_id, display_order, source_pdf_key, source_pdf_filename,
      source_pdf_size_bytes, page_count, source_pdf_hash, signed_pdf_key,
      signed_pdf_sha256, provider_revision_key, provider_revision_sha256,
      evidence_key, evidence_sha256, recipient_evidence_sha256
    ) values (
      new.id, new.id, 1, new.source_pdf_key, new.source_pdf_filename,
      new.source_pdf_size_bytes, new.page_count, new.source_pdf_hash, new.signed_pdf_key,
      new.signed_pdf_sha256, new.revision_key, new.revision_sha256,
      new.evidence_key, new.evidence_sha256, new.recipient_evidence_sha256
    );
  elsif (select count(*) from public.envelope_documents where envelope_id = new.id) = 1 then
    update public.envelope_documents set
      source_pdf_key = new.source_pdf_key, source_pdf_filename = new.source_pdf_filename,
      source_pdf_size_bytes = new.source_pdf_size_bytes, page_count = new.page_count,
      source_pdf_hash = new.source_pdf_hash, signed_pdf_key = new.signed_pdf_key,
      signed_pdf_sha256 = new.signed_pdf_sha256, provider_revision_key = new.revision_key,
      provider_revision_sha256 = new.revision_sha256,
      evidence_key = new.evidence_key, evidence_sha256 = new.evidence_sha256,
      recipient_evidence_sha256 = new.recipient_evidence_sha256
    where envelope_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger mirror_legacy_document_update on public.envelopes;
create trigger mirror_legacy_document_update after update of source_pdf_key,
  source_pdf_filename, source_pdf_size_bytes, page_count, source_pdf_hash,
  signed_pdf_key, signed_pdf_sha256, revision_key, revision_sha256,
  evidence_key, evidence_sha256, recipient_evidence_sha256 on public.envelopes
  for each row execute function public.signudoc_mirror_legacy_document();

-- Include envelopes completed by older writers since the initial backfill.
update public.envelope_documents d set
  evidence_key = e.evidence_key, evidence_sha256 = e.evidence_sha256,
  recipient_evidence_sha256 = e.recipient_evidence_sha256
from public.envelopes e where e.id = d.envelope_id
  and not exists (select 1 from public.envelope_documents other
    where other.envelope_id = d.envelope_id and other.id <> d.id)
  and (d.evidence_key, d.evidence_sha256, d.recipient_evidence_sha256)
    is distinct from (e.evidence_key, e.evidence_sha256, e.recipient_evidence_sha256);
