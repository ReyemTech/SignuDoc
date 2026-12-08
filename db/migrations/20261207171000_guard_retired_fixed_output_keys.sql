-- Drain old retention workers before moving names they may already have read.
-- This is RETENTION_ADVISORY_LOCK_ID, held by the job on its own connection.
select pg_advisory_xact_lock(746108323::bigint);
lock table public.pending_file_deletions in share row exclusive mode;

with moved as (
  delete from public.pending_file_deletions
  where storage_key ~ '^users/[^/]+/envelopes/[^/]+/(documents/[A-Za-z0-9_-]+/)?(final[.]pdf|certificates/(internal|recipient)[.]pdf)$'
  returning storage_key, envelope_id, queued_at, last_tried_at
)
insert into public.pending_finalization_output_deletions(storage_key,envelope_id,queued_at,last_tried_at)
select storage_key,envelope_id,queued_at,last_tried_at from moved
on conflict (storage_key) do nothing;

-- A restored document or template can own a fixed key after its original
-- envelope is gone. Route every legacy insert of a fixed name at commit.
create or replace function public.signudoc_guard_live_output_deletion() returns trigger
language plpgsql as $$
begin
  with moved as (
    delete from public.pending_file_deletions where storage_key = new.storage_key
    returning storage_key, envelope_id, queued_at, last_tried_at
  )
  insert into public.pending_finalization_output_deletions(storage_key,envelope_id,queued_at,last_tried_at)
  select storage_key,envelope_id,queued_at,last_tried_at from moved
  on conflict (storage_key) do nothing;
  return null;
end;
$$;
