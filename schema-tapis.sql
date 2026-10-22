-- Run once in the Supabase SQL editor (after schema.sql).
-- Sign in with Tapis (TACC's OAuth2 authorization-code flow, tapis_auth.py). The service keeps
-- each Tapis identity's tokens so the worker can call TACC services (the LiteLLM gateway to
-- VISTA) as that identity, refreshing the access token as needed. Only the service role reads
-- or writes this table: no grants, no policies.
create table public.tapis_tokens (
    username text primary key,                  -- Tapis username (tenant tacc)
    user_id uuid not null unique references auth.users on delete cascade,
    email text not null default '',
    access_token text not null,
    access_expires_at timestamptz not null,
    refresh_token text not null,
    refresh_expires_at timestamptz,
    updated_at timestamptz not null default now()
);
alter table public.tapis_tokens enable row level security;
revoke all on public.tapis_tokens from anon, authenticated;

-- The status bar says which way VISTA is reached: 'direct' (the deployment's own port) or
-- 'litellm' (TACC's LiteLLM gateway, with a Tapis token).
alter table public.prover_status add column if not exists vista_via text not null default '';
