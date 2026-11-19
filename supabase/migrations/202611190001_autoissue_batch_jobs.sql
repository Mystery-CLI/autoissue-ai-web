create table if not exists public.autoissue_batch_jobs (
  id uuid primary key default gen_random_uuid(),
  github_id bigint not null references public.autoissue_users(github_id) on delete cascade,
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
  updated_at timestamptz not null default now()
);
create index if not exists autoissue_batch_jobs_user_created_idx
  on public.autoissue_batch_jobs (github_id, created_at desc);
alter table public.autoissue_batch_jobs enable row level security;
revoke all on public.autoissue_batch_jobs from anon, authenticated;
alter table public.autoissue_batch_jobs add column if not exists workflow_run_id text;
