-- Two signers of one envelope may share an email address, as a couple with
-- one inbox does, when their names differ. Each still has their own signing
-- link, emailed code and fields, and the certificate names each of them. The
-- same name at the same address is one person entered twice, and stays
-- refused here as well as by the app.
--
-- The app compares names without case and with runs of spaces made one;
-- this index is the backstop for the plain duplicate. Its leading columns
-- also serve the lookups by address within an envelope that the old index
-- served. Rows written before this migration already have one address per
-- envelope, so building it cannot fail.
drop index if exists idx_signers_envelope_email;

create unique index if not exists idx_signers_envelope_email_name
  on public.signers(envelope_id, lower(email), lower(name));
