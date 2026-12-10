-- Each viewer organizes their own dashboard independently of the sender.
create table if not exists public.personal_envelope_folders (
  user_id text not null references public."user"(id) on delete cascade,
  id text not null,
  name text not null check (length(btrim(name)) between 1 and 80),
  primary key (user_id, id)
);

create unique index if not exists personal_envelope_folders_user_name_idx
  on public.personal_envelope_folders (user_id, lower(name));

create table if not exists public.personal_envelope_tags (
  user_id text not null references public."user"(id) on delete cascade,
  id text not null,
  name text not null check (length(btrim(name)) between 1 and 40),
  primary key (user_id, id)
);

create unique index if not exists personal_envelope_tags_user_name_idx
  on public.personal_envelope_tags (user_id, lower(name));

create table if not exists public.personal_envelope_folder_assignments (
  user_id text not null,
  envelope_id text not null references public.envelopes(id) on delete cascade,
  folder_id text not null,
  primary key (user_id, envelope_id),
  foreign key (user_id, folder_id)
    references public.personal_envelope_folders(user_id, id) on delete cascade
);

create index if not exists personal_envelope_folder_assignments_filter_idx
  on public.personal_envelope_folder_assignments (user_id, folder_id, envelope_id);
create index if not exists personal_envelope_folder_assignments_envelope_idx
  on public.personal_envelope_folder_assignments (envelope_id);

create table if not exists public.personal_envelope_tag_assignments (
  user_id text not null,
  envelope_id text not null references public.envelopes(id) on delete cascade,
  tag_id text not null,
  primary key (user_id, envelope_id, tag_id),
  foreign key (user_id, tag_id)
    references public.personal_envelope_tags(user_id, id) on delete cascade
);

create index if not exists personal_envelope_tag_assignments_filter_idx
  on public.personal_envelope_tag_assignments (user_id, tag_id, envelope_id);
create index if not exists personal_envelope_tag_assignments_envelope_idx
  on public.personal_envelope_tag_assignments (envelope_id);
