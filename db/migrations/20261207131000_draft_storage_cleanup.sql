-- Every key is unique to an envelope or protected by its claim generation.
create table public.draft_storage_cleanup (
  id text primary key,
  kind text not null check (kind in ('draft_sources','upload_release')),
  storage_keys text[] not null check (cardinality(storage_keys) > 0),
  due_at bigint not null
);
create index draft_storage_cleanup_due on public.draft_storage_cleanup (due_at, id);
