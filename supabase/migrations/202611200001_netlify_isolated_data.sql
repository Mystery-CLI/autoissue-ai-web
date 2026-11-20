-- Optional isolated data tables for the Netlify deployment.
-- Run this migration in the existing Supabase project before deploying Netlify.
-- Vercel continues using autoissue_users and autoissue_batch_jobs unchanged.

create table if not exists public.autoissue_users_netlify (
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

alter table public.autoissue_users_netlify enable row level security;
revoke all on public.autoissue_users_netlify from anon, authenticated;

create table if not exists public.autoissue_batch_jobs_netlify (
  id uuid primary key default gen_random_uuid(),
  github_id bigint not null references public.autoissue_users_netlify(github_id) on delete cascade,
  repository text not null,
  issue_numbers integer[] not null,
  base_branch text not null,
  base_sha text not null,
  base_tree_sha text not null,
  current_index integer not null default 0,
  status text not null default 'queued' check (status in ('queued','running','finalizing','completed','failed')),
  progress jsonb not null default '[]'::jsonb,
  issue_results jsonb not null default '[]'::jsonb,
  changes jsonb not null default '[]'::jsonb,
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  workflow_run_id text
);

create index if not exists autoissue_batch_jobs_netlify_user_created_idx
  on public.autoissue_batch_jobs_netlify (github_id, created_at desc);
alter table public.autoissue_batch_jobs_netlify enable row level security;
revoke all on public.autoissue_batch_jobs_netlify from anon, authenticated;
