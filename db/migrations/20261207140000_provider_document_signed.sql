alter table public.audit_events
  drop constraint if exists audit_events_event_check;

alter table public.audit_events
  add constraint audit_events_event_check
    check (event in (
      'created',
      'sent',
      'viewed',
      'signing_link_opened',
      'document_requested',
      'downloaded',
      'email_code_requested',
      'consented',
      'verified',
      'verification_failed',
      'signed',
      'provider_document_signed',
      'review_completed',
      'declined',
      'reminded_manual',
      'email_sent',
      'completed',
      'voided',
      'deadline_changed',
      'expired',
      'reminded_auto',
      'reauthentication_failed',
      'copied',
      'signer_corrected',
      'approved',
      'rejected'
    ));
