-- When a signer agrees to use electronic records and signatures.
--
-- * app_settings.consent_at_finish: false (the default, as before) asks
--   before the document opens. True asks in the Finish dialog, after the
--   signer has read the document, for simple signatures only: approvers,
--   Part 11 envelopes and certificate signatures still ask first. Either
--   way the signature is refused until the agreement is recorded.

alter table public.app_settings
  add column if not exists consent_at_finish boolean not null default false;
