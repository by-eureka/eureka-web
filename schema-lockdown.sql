-- Run once (after every other schema-*.sql); safe to run again.
-- TACC accounts only. An Eureka account can be used only while it is linked to a TACC identity
-- (a row in tapis_tokens, written by tapis_auth.py after TACC's OAuth2 sign-in). Four layers:
--   1. no access token is issued or refreshed for an unlinked account (tacc_access_token_hook,
--      switched on in Supabase's auth settings by scripts/lockdown.py);
--   2. a restrictive row-level policy on every table: the caller must be linked;
--   3. the `anon` role (the public key without a session) has no privileges at all;
--   4. proving needs the operator's approval per TACC username (prover_access).
-- The servers repeat the check: tapis_auth.linked() in project_git.py and worker.py, and the
-- tools gateway (REQUIRE_TACC=1).

-- When the person last signed in at TACC (tapis_auth.complete). updated_at also moves when the
-- worker refreshes a Tapis token, so it cannot stand for this.
alter table public.tapis_tokens add column if not exists signed_in_at timestamptz;
update public.tapis_tokens set signed_in_at = updated_at where signed_in_at is null;
alter table public.tapis_tokens alter column signed_in_at set default now();
alter table public.tapis_tokens alter column signed_in_at set not null;

-- 1. The token gate -------------------------------------------------------------------------
-- Supabase Auth calls this before it issues any access token, a refresh included, and issues
-- none when it returns an error. Three rules:
--   * the account is linked to a TACC identity;
--   * a new session starts only within 10 minutes of a sign-in at TACC, and only by redeeming
--     the one-time link tapis_auth.py makes (so a password, an emailed link, GitHub or any
--     other method cannot start one);
--   * a session is refreshed for 24 hours after the sign-in at TACC, then the person signs in
--     there again (an account TACC has closed is out within a day).
-- Not security definer (Supabase advises against it for hooks): the auth server's role gets
-- exactly the two columns it needs.
create or replace function public.tacc_access_token_hook(event jsonb)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
    signed timestamptz;
    method text := coalesce(event ->> 'authentication_method', '');
    refused text;
begin
    select t.signed_in_at into signed from public.tapis_tokens t
        where t.user_id = (event ->> 'user_id')::uuid;
    if signed is null then
        refused := 'Eureka accounts are TACC accounts: sign in with TACC.';
    elsif method = 'token_refresh' then
        if signed < now() - interval '24 hours' then
            refused := 'Your session has ended: sign in with TACC again.';
        end if;
    elsif method not in ('magiclink', 'otp') or signed < now() - interval '10 minutes' then
        refused := 'Sign in with TACC.';
    end if;
    if refused is not null then
        return jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', refused));
    end if;
    return jsonb_build_object('claims', event -> 'claims');
end $$;
revoke all on function public.tacc_access_token_hook(jsonb) from public, anon, authenticated;
grant execute on function public.tacc_access_token_hook(jsonb) to supabase_auth_admin;
grant usage on schema public to supabase_auth_admin;
grant select (user_id, signed_in_at) on public.tapis_tokens to supabase_auth_admin;
drop policy if exists "auth server reads links" on public.tapis_tokens;
create policy "auth server reads links" on public.tapis_tokens for select to supabase_auth_admin using (true);

-- 2. Every table: the caller is a linked account --------------------------------------------
create or replace function public.is_tacc()
returns boolean language sql stable security definer set search_path = '' as $$
    select exists (select 1 from public.tapis_tokens t where t.user_id = (select auth.uid()))
$$;

-- The caller's TACC username, or null.
create or replace function public.tacc_username()
returns text language sql stable security definer set search_path = '' as $$
    select t.username from public.tapis_tokens t where t.user_id = (select auth.uid())
$$;

-- 4. Proving needs approval ------------------------------------------------------------------
-- One row per TACC username that asked to use the prover (which spends model credit and TACC
-- pods). The person asks from /app/prove (request_prover_access); the operator decides with
-- scripts/prover-access.py. Replaces the `allowed` table (emails and domains, '*' for all).
create table if not exists public.prover_access (
    username text primary key,                 -- TACC username
    status text not null default 'requested' check (status in ('requested', 'approved', 'denied')),
    note text not null default '' check (length(note) <= 500),   -- what the person wrote when asking
    requested_at timestamptz not null default now(),
    decided_at timestamptz
);
alter table public.prover_access enable row level security;
revoke all on public.prover_access from anon, authenticated;
grant select on public.prover_access to authenticated;
drop policy if exists "read own prover access" on public.prover_access;
create policy "read own prover access" on public.prover_access for select to authenticated
    using (username = (select public.tacc_username()));

create or replace function public.request_prover_access(note text default '')
returns text language plpgsql security definer set search_path = '' as $$
declare name text := public.tacc_username(); current text;
begin
    if name is null then
        raise exception 'sign in with TACC first';
    end if;
    insert into public.prover_access (username, note) values (name, left(coalesce(note, ''), 500))
        on conflict (username) do nothing;
    select a.status into current from public.prover_access a where a.username = name;
    return current;
end $$;

create or replace function public.may_submit()
returns boolean language sql stable security definer set search_path = '' as $$
    select exists (
        select 1 from public.prover_access a join public.tapis_tokens t on t.username = a.username
        where t.user_id = (select auth.uid()) and a.status = 'approved')
$$;
drop table if exists public.allowed;

-- Invitations are bound by email only for a linked account.
create or replace function public.engine_claim_memberships()
returns integer language plpgsql security definer set search_path = public as $$
declare n integer;
begin
    if not public.is_tacc() then
        return 0;
    end if;
    update engine_project_members set user_id = auth.uid()
    where user_id is null and email = lower(coalesce(auth.jwt() ->> 'email', '-'));
    get diagnostics n = row_count;
    return n;
end $$;

-- 2 and 3, applied to whatever tables and functions exist now ----------------------------------
do $$
declare t text; f text;
begin
    for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'tapis_tokens' loop
        execute format('alter table public.%I enable row level security', t);
        execute format('drop policy if exists "tacc accounts only" on public.%I', t);
        execute format('create policy "tacc accounts only" on public.%I as restrictive for all '
                       'to anon, authenticated using ((select public.is_tacc())) '
                       'with check ((select public.is_tacc()))', t);
    end loop;
    for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname = 'public' and p.proname <> 'tacc_access_token_hook' loop
        execute format('revoke execute on function %s from public, anon', f);
    end loop;
end $$;
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;
alter default privileges in schema public revoke all on tables from anon;
alter default privileges in schema public revoke all on sequences from anon;
alter default privileges in schema public revoke execute on functions from public, anon;
grant execute on function public.is_tacc(), public.tacc_username(), public.may_submit(),
    public.request_prover_access(text), public.engine_claim_memberships(),
    public.engine_project_role(uuid), public.engine_file_owner(uuid) to authenticated;
-- The worker's counter stays the service role's alone (schema-byok.sql).
revoke execute on function public.model_key_add_usage(uuid, text, bigint, bigint, bigint, bigint, numeric, text) from authenticated;

-- Sessions of accounts that never signed in with TACC end now (their rows and files stay; the
-- account is theirs again when they sign in with a TACC account that has the same email).
delete from auth.sessions s where not exists (select 1 from public.tapis_tokens t where t.user_id = s.user_id);
