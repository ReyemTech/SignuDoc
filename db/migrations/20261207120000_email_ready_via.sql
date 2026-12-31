-- What the last test email that got through was sent through, for drivers
-- whose readiness depends on more than the sender address (an SMTP server
-- and its login). Null when unknown, which counts as "not tested" for those
-- drivers and changes nothing for Resend.

alter table public.app_settings
  add column if not exists email_ready_via text;
