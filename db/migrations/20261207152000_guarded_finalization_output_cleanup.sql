-- RETENTION_ADVISORY_LOCK_ID in src/lib/retention-job.ts. A legacy sweep may
-- already hold reusable names in memory. Drain it before taking any table locks
-- it needs to finish; keep new sweeps out until the guarded queue is committed.
select pg_advisory_xact_lock(746108323::bigint);

-- Old retention workers delete anything they can see in pending_file_deletions.
-- Synchronous signing reuses the same final and certificate names on retry.
create table public.pending_finalization_output_deletions (
  storage_key text primary key,
  envelope_id text not null,
  queued_at bigint not null,
  last_tried_at bigint
);
create index pending_finalization_output_deletions_order_idx
  on public.pending_finalization_output_deletions (last_tried_at nulls first, queued_at);

lock table public.pending_file_deletions in share row exclusive mode;

-- Rescue reusable names queued before this migration. Once their envelope is
-- retired those names cannot be published again and old workers may clean up.
with moved as (
  delete from public.pending_file_deletions p
  where p.storage_key ~ '^users/[^/]+/envelopes/[^/]+/(documents/[A-Za-z0-9_-]+/)?(final[.]pdf|certificates/(internal|recipient)[.]pdf)$'
    and exists (select 1 from public.envelopes e where e.id = p.envelope_id)
  returning *
)
insert into public.pending_finalization_output_deletions
  (storage_key, envelope_id, queued_at, last_tried_at)
select storage_key, envelope_id, queued_at, last_tried_at from moved;

-- An earlier signer may still insert into the old queue. Resolve ownership at
-- commit so an envelope purged in the same transaction keeps its ordinary
-- cleanup, while a live envelope's names never become visible to old workers.
create function public.signudoc_guard_live_output_deletion() returns trigger
language plpgsql as $$
begin
  if exists (select 1 from public.envelopes where id = new.envelope_id) then
    with moved as (
      delete from public.pending_file_deletions where storage_key = new.storage_key
      returning storage_key, envelope_id, queued_at, last_tried_at
    )
    insert into public.pending_finalization_output_deletions
      (storage_key, envelope_id, queued_at, last_tried_at)
    select storage_key, envelope_id, queued_at, last_tried_at from moved
    on conflict (storage_key) do nothing;
  end if;
  return null;
end;
$$;
create constraint trigger guard_live_output_deletion
  after insert on public.pending_file_deletions deferrable initially deferred
  for each row when (new.storage_key ~ '^users/[^/]+/envelopes/[^/]+/(documents/[A-Za-z0-9_-]+/)?(final[.]pdf|certificates/(internal|recipient)[.]pdf)$')
  execute function public.signudoc_guard_live_output_deletion();
