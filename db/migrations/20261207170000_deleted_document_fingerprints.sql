-- Keep public verification of a deleted packet indexed by its finished hashes.
create index idx_system_audit_events_deleted_document_fingerprints
  on public.system_audit_events using gin ((metadata->'documentFingerprints'))
  where event = 'envelope_deleted';
