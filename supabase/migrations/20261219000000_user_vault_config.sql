-- Per-user vault connection: the GitHub repository that holds the user's
-- Markdown notes ("second brain"), plus an access token encrypted at the
-- app layer with the same scheme as user_ai_config.
--
-- One row per user. The MCP vault tools resolve this row from the validated
-- token's user_id; nothing here is shared between users.

create table public.user_vault_config (
  user_id uuid primary key references auth.users(id) on delete cascade,
  repo_owner text not null,
  repo_name text not null,
  branch text not null default 'main',
  encrypted_token text not null,  -- AES-256-GCM encrypted blob
  token_hint text,                -- e.g. "github_pat_...xK9q", for display only
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.user_vault_config enable row level security;

-- Explicit grants: Supabase no longer auto-grants Data API access to new
-- tables in the public schema (see _TEMPLATE.sql).
grant select, insert, update, delete on public.user_vault_config to authenticated;
grant select, insert, update, delete on public.user_vault_config to service_role;

create policy "owner can read"
  on public.user_vault_config
  for select to authenticated
  using (auth.uid() = user_id);

create policy "owner can write"
  on public.user_vault_config
  for insert to authenticated
  with check (auth.uid() = user_id);

create policy "owner can update"
  on public.user_vault_config
  for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "owner can delete"
  on public.user_vault_config
  for delete to authenticated
  using (auth.uid() = user_id);
