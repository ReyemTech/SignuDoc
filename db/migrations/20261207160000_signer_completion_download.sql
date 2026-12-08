-- A successful packet submission grants its browser a separate, expiring
-- download credential. The signing invitation itself stays spent.
alter table public.signers
  add column completion_download_token_hash text,
  add column completion_download_expires_at bigint,
  add constraint completion_download_token_pair check (
    (completion_download_token_hash is null) = (completion_download_expires_at is null)
  );
create unique index signers_completion_download_token_hash
  on public.signers(completion_download_token_hash)
  where completion_download_token_hash is not null;
