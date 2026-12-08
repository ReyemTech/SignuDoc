-- Let an in-flight scheduled sweep finish before changing its lock protocol.
select pg_advisory_xact_lock(746108323::bigint);

-- Writers share ownership of a key. A sweeper exclusively holds the same
-- key from its reference check through storage DELETE and queue acknowledgement.
-- Fail a racing attachment so it cannot resume with bytes just deleted.
create function public.signudoc_attach_storage_keys() returns trigger language plpgsql as $$
declare
  written jsonb := to_jsonb(new);
  previous jsonb := case when tg_op='UPDATE' then to_jsonb(old) else '{}'::jsonb end;
  candidate text;
begin
  for candidate in
    with changed as (
      select name, written->name as value from unnest(tg_argv) name
      where written->name is distinct from previous->name
    ), keys as (
      select name, item from changed
      cross join lateral jsonb_array_elements_text(
        case when jsonb_typeof(value)='array' then value else jsonb_build_array(value) end
      ) item
    )
    select item from keys where item is not null and item <> ''
    union
    select regexp_replace(item,'/internal[.](pdf|json)$','/recipient.\1')
      from keys where name='evidence_key' and item ~ '/internal[.](pdf|json)$'
    order by 1
  loop
    if not pg_try_advisory_xact_lock_shared(hashtextextended(candidate,37)) then
      raise exception 'Storage key is being retired; retry with the stored bytes'
        using errcode='40001';
    end if;
  end loop;
  return new;
end;
$$;

create trigger attach_storage_keys before insert or update of source_pdf_key,signed_pdf_key,evidence_key,revision_key
  on public.envelopes for each row execute function public.signudoc_attach_storage_keys('source_pdf_key','signed_pdf_key','evidence_key','revision_key');
create trigger attach_storage_keys before insert or update of source_pdf_key,signed_pdf_key,evidence_key,provider_revision_key
  on public.envelope_documents for each row execute function public.signudoc_attach_storage_keys('source_pdf_key','signed_pdf_key','evidence_key','provider_revision_key');
create trigger attach_storage_keys before insert or update of source_pdf_key
  on public.templates for each row execute function public.signudoc_attach_storage_keys('source_pdf_key');
create trigger attach_storage_keys before insert or update of image_key
  on public.fields for each row execute function public.signudoc_attach_storage_keys('image_key');
create trigger attach_storage_keys before insert or update of revision_key
  on public.provider_signing_sessions for each row execute function public.signudoc_attach_storage_keys('revision_key');
create trigger attach_storage_keys before insert or update of storage_keys
  on public.finalization_attempts for each row execute function public.signudoc_attach_storage_keys('storage_keys');
create trigger attach_storage_keys before insert or update of storage_keys
  on public.finalization_document_checkpoints for each row execute function public.signudoc_attach_storage_keys('storage_keys');

-- An enqueue must wait for an older sweeper's acknowledgement before ON CONFLICT
-- decides whether its own retry already exists. Includes legacy SQL and cascades.
create function public.signudoc_lock_queued_storage_key() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.storage_key,37));
  return new;
end;
$$;
create trigger lock_queued_storage_key before insert on public.pending_file_deletions
  for each row execute function public.signudoc_lock_queued_storage_key();
create trigger lock_queued_storage_key before insert on public.pending_finalization_output_deletions
  for each row execute function public.signudoc_lock_queued_storage_key();
