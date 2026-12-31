-- Templates made straight from a PDF, without an envelope.
--
-- A template can now be set up the way a draft is: upload a PDF, name the
-- roles, place the fields. It is saved as it goes, so it needs what a
-- draft's field editor relies on (see src/lib/template-editing.ts):
--
-- * fields_revision: counts saves of the field list, so a save made from
--   an editor that has fallen behind is refused instead of overwriting a
--   newer list.
-- * pages: the size of each page, as the editor draws it:
--   [{ "pageNumber": 1, "widthPt": 612, "heightPt": 792 }, ...]. Templates
--   saved before this have none, and it is read from their PDF when needed.
--
-- An older version of the app runs on the migrated database and ignores
-- both columns.

alter table public.templates
  add column if not exists fields_revision integer not null default 0;

alter table public.templates
  add column if not exists pages jsonb;
