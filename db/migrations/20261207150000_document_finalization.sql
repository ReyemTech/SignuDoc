alter table public.envelope_documents
  add column evidence_key text,
  add column evidence_sha256 text,
  add column recipient_evidence_sha256 text;

update public.envelope_documents d set evidence_key=e.evidence_key,
  evidence_sha256=e.evidence_sha256, recipient_evidence_sha256=e.recipient_evidence_sha256
from public.envelopes e where d.envelope_id=e.id and d.signed_pdf_key=e.signed_pdf_key;

alter table public.finalization_attempts drop constraint finalization_attempts_storage_keys_check,
  add check (cardinality(storage_keys) > 0 and cardinality(storage_keys) % 3 = 0);

-- Only complete, read-back verified document triples enter this table. No
-- public download pointer changes until the whole packet is ready.
create table public.finalization_document_checkpoints (
  job_id uuid not null references public.recovery_jobs(id) on delete cascade,
  document_id text not null,
  lease_token uuid not null,
  storage_keys text[] not null check (cardinality(storage_keys) = 3),
  signed_sha text not null, evidence_sha text not null, recipient_sha text not null,
  primary key(job_id, document_id)
);

-- Run before the job or its checkpoints can be cascade-deleted. Losing a
-- lease drains in-flight PUTs, then queues only its uncheckpointed names.
drop trigger retire_finalization_attempt on public.recovery_jobs;
create or replace function public.retire_finalization_attempt() returns trigger language plpgsql as $$
declare
  retired_keys text[];
  abandon boolean;
begin
  if old.kind = 'finalize_envelope' then
    abandon := tg_op = 'DELETE' or new.state in ('cancelled','needs_attention');
    if tg_op = 'DELETE' or old.lease_token is distinct from new.lease_token then
      delete from public.finalization_attempts where job_id=old.id and lease_token=old.lease_token
        returning storage_keys into retired_keys;
      if tg_op = 'DELETE' or new.state <> 'succeeded' then
        insert into public.pending_file_deletions (storage_key,envelope_id,queued_at)
          select k,old.envelope_id,floor(extract(epoch from clock_timestamp()))
          from unnest(retired_keys) k where not exists (
            select 1 from public.finalization_document_checkpoints c where c.job_id=old.id and k=any(c.storage_keys))
          on conflict (storage_key) do nothing;
      end if;
    end if;
    if abandon then
      insert into public.pending_file_deletions (storage_key,envelope_id,queued_at)
        select unnest(storage_keys),old.envelope_id,floor(extract(epoch from clock_timestamp()))
        from public.finalization_document_checkpoints where job_id=old.id on conflict (storage_key) do nothing;
    end if;
    if abandon or new.state='succeeded' then
      delete from public.finalization_document_checkpoints where job_id=old.id;
    end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end
$$;
create trigger retire_finalization_attempt before update of lease_token, state or delete on public.recovery_jobs
for each row execute function public.retire_finalization_attempt();
