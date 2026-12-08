-- The migrator wraps the entire migration in a transaction. Hold envelope
-- writers until the backfill and compatibility triggers are both in place.
lock table public.envelopes in share row exclusive mode;

create table public.envelope_documents (
  id text primary key,
  envelope_id text not null references public.envelopes(id) on delete cascade,
  display_order integer not null check (display_order > 0),
  source_pdf_key text not null,
  source_pdf_filename text not null,
  source_pdf_size_bytes bigint not null check (source_pdf_size_bytes > 0),
  page_count integer not null check (page_count > 0),
  source_pdf_hash text not null check (length(source_pdf_hash) = 64),
  signed_pdf_key text,
  signed_pdf_sha256 text check (length(signed_pdf_sha256) = 64),
  provider_revision_key text,
  provider_revision_sha256 text,
  unique (envelope_id, display_order),
  unique (envelope_id, id)
);

-- The first document's ID can be derived by old writers throughout rollout.
insert into public.envelope_documents (
  id, envelope_id, display_order, source_pdf_key, source_pdf_filename,
  source_pdf_size_bytes, page_count, source_pdf_hash, signed_pdf_key,
  signed_pdf_sha256, provider_revision_key, provider_revision_sha256
)
select id, id, 1, source_pdf_key, source_pdf_filename,
  source_pdf_size_bytes, page_count, source_pdf_hash, signed_pdf_key,
  signed_pdf_sha256, revision_key, revision_sha256
from public.envelopes;

alter table public.envelope_pages add column document_id text,
  add foreign key (envelope_id, document_id) references public.envelope_documents(envelope_id, id) on delete cascade;
alter table public.fields add column document_id text,
  add foreign key (envelope_id, document_id) references public.envelope_documents(envelope_id, id) on delete cascade;
alter table public.provider_signing_sessions add column document_id text,
  add foreign key (envelope_id, document_id) references public.envelope_documents(envelope_id, id) on delete cascade;

update public.envelope_pages set document_id = envelope_id;
update public.fields set document_id = envelope_id;
update public.provider_signing_sessions set document_id = envelope_id;

alter table public.envelope_pages
  drop constraint envelope_pages_envelope_id_page_number_key,
  add unique (document_id, page_number);
create index idx_fields_document_page on public.fields(document_id, page, created_at, id);

-- Legacy pods may create a draft or finish a signature after the backfill.
-- Keep their single-document artifact writes visible to document readers.
create function public.signudoc_mirror_legacy_document() returns trigger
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
      signed_pdf_sha256, provider_revision_key, provider_revision_sha256
    ) values (
      new.id, new.id, 1, new.source_pdf_key, new.source_pdf_filename,
      new.source_pdf_size_bytes, new.page_count, new.source_pdf_hash, new.signed_pdf_key,
      new.signed_pdf_sha256, new.revision_key, new.revision_sha256
    );
  elsif not exists (select 1 from public.envelope_documents where envelope_id = new.id and display_order <> 1) then
    update public.envelope_documents set
      source_pdf_key = new.source_pdf_key, source_pdf_filename = new.source_pdf_filename,
      source_pdf_size_bytes = new.source_pdf_size_bytes, page_count = new.page_count,
      source_pdf_hash = new.source_pdf_hash, signed_pdf_key = new.signed_pdf_key,
      signed_pdf_sha256 = new.signed_pdf_sha256, provider_revision_key = new.revision_key,
      provider_revision_sha256 = new.revision_sha256
    where envelope_id = new.id and display_order = 1;
  end if;
  return new;
end;
$$;
-- A full backup restores its own ordered rows. Deferring this insert until
-- commit preserves the backed-up collection as long as it has any documents.
create constraint trigger mirror_legacy_document_insert after insert on public.envelopes
  deferrable initially immediate
  for each row execute function public.signudoc_mirror_legacy_document();
create trigger mirror_legacy_document_update after update of source_pdf_key,
  source_pdf_filename, source_pdf_size_bytes, page_count, source_pdf_hash,
  signed_pdf_key, signed_pdf_sha256, revision_key, revision_sha256 on public.envelopes
  for each row execute function public.signudoc_mirror_legacy_document();

create function public.signudoc_attach_legacy_document() returns trigger
language plpgsql as $$
begin
  -- An omitted ID is only unambiguous for a single-document envelope.
  new.document_id := (select id from public.envelope_documents where envelope_id = new.envelope_id);
  if new.document_id is null then
    raise exception 'No document for envelope %', new.envelope_id using errcode = 'foreign_key_violation';
  end if;
  return new;
end;
$$;
create trigger attach_legacy_document before insert or update of document_id, envelope_id on public.envelope_pages
  for each row when (new.document_id is null) execute function public.signudoc_attach_legacy_document();
create trigger attach_legacy_document before insert or update of document_id, envelope_id on public.fields
  for each row when (new.document_id is null) execute function public.signudoc_attach_legacy_document();
create trigger attach_legacy_document before insert or update of document_id, envelope_id on public.provider_signing_sessions
  for each row when (new.document_id is null) execute function public.signudoc_attach_legacy_document();

alter table public.signers drop constraint signers_status_check,
  add constraint signers_status_check check (status in ('pending', 'notified', 'signed', 'reviewed', 'declined'));

alter table public.audit_events
  drop constraint if exists audit_events_event_check;

alter table public.audit_events
  add constraint audit_events_event_check
    check (event in (
      'created',
      'sent',
      'viewed',
      'signing_link_opened',
      'document_requested',
      'downloaded',
      'email_code_requested',
      'consented',
      'verified',
      'verification_failed',
      'signed',
      'review_completed',
      'declined',
      'reminded_manual',
      'email_sent',
      'completed',
      'voided',
      'deadline_changed',
      'expired',
      'reminded_auto',
      'reauthentication_failed',
      'copied',
      'signer_corrected',
      'approved',
      'rejected'
    ));
