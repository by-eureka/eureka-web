-- Run once in the Supabase SQL editor (after schema.sql).
-- API keys for Eureka Engine (the Lean tools API at /api/v1/*). The browser
-- generates a key `ek_` + 40 hex characters, stores sha256(key) here and shows
-- the key once; the gateway (service role key) looks keys up by hash and
-- updates last_used_at. The key itself is never stored anywhere.
create table public.engine_api_keys (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    key_hash text not null unique,          -- sha256 hex of the key; the key itself is never stored
    key_prefix text not null,               -- first 12 chars, for display
    label text not null default '' check (length(label) <= 80),
    created_at timestamptz not null default now(),
    last_used_at timestamptz,
    revoked boolean not null default false
);

alter table public.engine_api_keys enable row level security;

create policy "read own keys" on public.engine_api_keys
    for select using (auth.uid() = user_id);

-- Users create keys for themselves only; a new key is live and unused.
create policy "create own keys" on public.engine_api_keys
    for insert with check (
        auth.uid() = user_id and revoked = false and last_used_at is null
    );

-- The only change a user may make is to revoke a key. Everything else stays as
-- it was (the check compares against the stored row through this subquery).
create policy "revoke own keys" on public.engine_api_keys
    for update using (auth.uid() = user_id)
    with check (
        auth.uid() = user_id and revoked = true
        and (select count(*) from public.engine_api_keys k
             where k.id = engine_api_keys.id
               and k.user_id = engine_api_keys.user_id
               and k.key_hash = engine_api_keys.key_hash
               and k.key_prefix = engine_api_keys.key_prefix
               and k.label = engine_api_keys.label
               and k.created_at = engine_api_keys.created_at
               and k.last_used_at is not distinct from engine_api_keys.last_used_at) = 1
    );

-- No delete policy: revoked keys stay visible in the list. The gateway's
-- service role bypasses RLS to read key_hash and write last_used_at.
