-- Run once in the Supabase SQL editor (after schema.sql).
-- Bring your own model key for the Eureka prover: when the VISTA deployment is offline (or
-- whenever the user prefers), worker.py runs that user's jobs against DeepSeek's public API with
-- the user's own key, under a spend limit the user sets. Every job records the tokens it used.

-- The prover's own status, written by worker.py (service role) and readable by everyone.
create table public.prover_status (
    id int primary key default 1 check (id = 1),
    vista_online boolean not null default false,
    checked_at timestamptz not null default now(),
    detail text not null default '',        -- why it is offline, in words
    endpoint text not null default '',      -- host of the VISTA deployment (no port, no key)
    model text not null default '',         -- the model served there
    fallback_model text not null default '', -- what a user's own key runs (deepseek-flash)
    worker_alive_at timestamptz not null default now()
);
alter table public.prover_status enable row level security;
create policy "anyone reads prover status" on public.prover_status for select using (true);
-- No insert/update policies: only the worker (service role) writes.
alter publication supabase_realtime add table public.prover_status;

-- One key per user and provider. The key column is readable only by the service role: users
-- can write it (insert/update) but never read it back; `key_hint` shows its last characters.
create table public.model_keys (
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    provider text not null default 'deepseek' check (provider in ('deepseek')),
    api_key text not null check (length(api_key) between 20 and 400),
    key_hint text not null default '' check (length(key_hint) <= 8),
    model text not null default 'deepseek-flash' check (model in ('deepseek-flash')),
    spend_limit_usd numeric(10, 2) not null check (spend_limit_usd > 0 and spend_limit_usd <= 1000),
    use_when text not null default 'offline' check (use_when in ('offline', 'always')),
    -- Counters, written by the worker only (users have no update grant on them).
    spent_usd numeric(12, 6) not null default 0,
    input_tokens bigint not null default 0,
    cached_input_tokens bigint not null default 0,
    output_tokens bigint not null default 0,
    reasoning_tokens bigint not null default 0,
    jobs_run int not null default 0,
    last_used_at timestamptz,
    last_error text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (user_id, provider)
);
alter table public.model_keys enable row level security;

-- Column privileges: the table-level grants Supabase gives `authenticated` are replaced by
-- column lists, so the key itself and the counters are out of the browser's reach.
revoke all on public.model_keys from anon, authenticated;
grant select (user_id, provider, key_hint, model, spend_limit_usd, use_when, spent_usd, input_tokens,
              cached_input_tokens, output_tokens, reasoning_tokens, jobs_run, last_used_at, last_error,
              created_at, updated_at)
    on public.model_keys to authenticated;
grant insert (user_id, provider, api_key, key_hint, model, spend_limit_usd, use_when)
    on public.model_keys to authenticated;
grant update (api_key, key_hint, model, spend_limit_usd, use_when, updated_at)
    on public.model_keys to authenticated;
grant delete on public.model_keys to authenticated;

create policy "read own model keys" on public.model_keys for select using (auth.uid() = user_id);
create policy "add own model key" on public.model_keys for insert with check (auth.uid() = user_id);
create policy "change own model key" on public.model_keys for update
    using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "remove own model key" on public.model_keys for delete using (auth.uid() = user_id);

create or replace function public.model_keys_touch() returns trigger
language plpgsql as $$ begin new.updated_at := now(); return new; end $$;
create trigger model_keys_touch before update on public.model_keys
    for each row execute function public.model_keys_touch();

-- Atomic usage accounting for the worker (service role only).
create or replace function public.model_key_add_usage(
    uid uuid, prov text, input bigint, cached bigint, output bigint, reasoning bigint,
    cost numeric, error text default null)
returns void language sql security definer set search_path = public as $$
    update model_keys set
        spent_usd = spent_usd + cost,
        input_tokens = input_tokens + input,
        cached_input_tokens = cached_input_tokens + cached,
        output_tokens = output_tokens + output,
        reasoning_tokens = reasoning_tokens + reasoning,
        jobs_run = jobs_run + 1,
        last_used_at = now(),
        last_error = error
    where user_id = uid and provider = prov
$$;
revoke execute on function public.model_key_add_usage from public, anon, authenticated;

-- Jobs record where they ran and what they used.
alter table public.jobs
    add column provider text check (provider in ('vista', 'deepseek')),  -- null until the worker routes it
    add column model text,
    add column usage jsonb,          -- {input_tokens, cached_input_tokens, output_tokens, reasoning_tokens,
                                    --  turns, attempts: [{label, status, turns, usage}], cost_usd, pricing}
    add column cost_usd numeric(12, 6);

drop policy "submit own jobs" on public.jobs;
create policy "submit own jobs" on public.jobs
    for insert with check (
        auth.uid() = user_id and public.may_submit() and status = 'queued'
        and proof is null and log is null and started_at is null and finished_at is null
        and provider is null and model is null and usage is null and cost_usd is null
    );

-- The sandbox pool (Beam on Tapis) is probed too: while it is unreachable every job would fail
-- at start-up, so the worker holds jobs and the status bar says why.
alter table public.prover_status
    add column pool_online boolean not null default true,
    add column pool_detail text not null default '';

-- Which pool the sandboxes ran in: 'tapis', or 'local' (the failsafe pool on the server).
alter table public.prover_status add column pool text not null default '';
alter table public.jobs add column pool text check (pool in ('tapis', 'local'));
drop policy "submit own jobs" on public.jobs;
create policy "submit own jobs" on public.jobs
    for insert with check (
        auth.uid() = user_id and public.may_submit() and status = 'queued'
        and proof is null and log is null and started_at is null and finished_at is null
        and provider is null and model is null and usage is null and cost_usd is null and pool is null
    );
