-- Templates that teammates can use.
--
-- A template is its owner's alone until they share it. A shared template can
-- be seen and used (to start a draft, or to send to many) by everyone on a
-- team with its owner, and by administrators, who may also delete it. Only
-- its owner shares it, stops sharing it, or keeps it private. A draft made
-- from it belongs to the person who made it. See src/lib/templates.ts.
--
-- Existing templates stay private.

alter table public.templates
  add column if not exists shared_with_teams boolean not null default false;
