-- Run once in Supabase SQL Editor. Tokens are encrypted by the application before storage.
create table if not exists public.autoissue_users (
  github_id bigint primary key,
  github_login text not null,
  avatar_url text,
  encrypted_access_token text not null,
  token_iv text not null,
  token_auth_tag text not null,
  token_updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.autoissue_users enable row level security;
-- No client-side policies: only the server-side service-role client can access this table.
revoke all on public.autoissue_users from anon, authenticated;
