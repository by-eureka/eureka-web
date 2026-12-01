-- Run once (after schema-byok.sql and schema-workflows.sql; then rerun schema-lockdown.sql).
-- Each account chooses its own model: a gateway (any endpoint that speaks OpenAI's Responses
-- API, `POST <base_url>/responses`, which is what the harness sends), a model of that gateway,
-- and the account's own API key. Nothing here names a provider: the service has no model of
-- its own unless the operator configures one (worker.py: SHARED_* or VISTA).

-- One model setting per account. `provider` stays as the fixed word 'own' (it is part of the
-- primary key and of the worker's accounting call).
alter table public.model_keys drop constraint if exists model_keys_provider_check;
alter table public.model_keys drop constraint if exists model_keys_model_check;
update public.model_keys set provider = 'own' where provider <> 'own';
alter table public.model_keys alter column provider set default 'own';
alter table public.model_keys add constraint model_keys_provider_check check (provider = 'own');
alter table public.model_keys alter column model drop default;
alter table public.model_keys add constraint model_keys_model_check
    check (length(model) between 1 and 200 and model !~ '\s');
alter table public.model_keys alter column use_when set default 'always';

alter table public.model_keys
    -- 'openrouter', 'openai' or 'custom': which preset the person picked (the site's form only)
    add column if not exists gateway text not null default 'custom' check (gateway ~ '^[a-z0-9-]{1,40}$'),
    -- The gateway's base URL; the harness posts to <base_url>/responses. https only, no
    -- credentials, query or fragment; worker.py also refuses a host that is not public.
    add column if not exists base_url text not null default ''
        check (base_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$' and length(base_url) <= 300),
    -- USD per million tokens, to enforce the spend limit. Null: the worker looks the model up in
    -- the gateway's public price list when it has one (OpenRouter), else the cost is unknown.
    add column if not exists price_input numeric(12, 6) check (price_input >= 0),
    add column if not exists price_cached numeric(12, 6) check (price_cached >= 0),
    add column if not exists price_output numeric(12, 6) check (price_output >= 0),
    -- Written by the worker after it asked the gateway for one short answer with this key and
    -- model: when, and what went wrong (null: it answered). Cleared when the setting changes.
    add column if not exists checked_at timestamptz,
    add column if not exists check_error text;

create or replace function public.model_keys_touch() returns trigger
language plpgsql as $$
begin
    new.updated_at := now();
    if new.api_key is distinct from old.api_key or new.base_url is distinct from old.base_url
       or new.model is distinct from old.model then
        new.checked_at := null;
        new.check_error := null;
        new.last_error := null;
    end if;
    return new;
end $$;

-- The browser writes the setting and never reads the key back; the counters and the check are
-- the worker's.
revoke all on public.model_keys from anon, authenticated;
grant select (user_id, provider, gateway, base_url, model, key_hint, spend_limit_usd, use_when, price_input,
              price_cached, price_output, checked_at, check_error, spent_usd, input_tokens, cached_input_tokens,
              output_tokens, reasoning_tokens, jobs_run, last_used_at, last_error, created_at, updated_at)
    on public.model_keys to authenticated;
grant insert (user_id, provider, gateway, base_url, model, api_key, key_hint, spend_limit_usd, use_when,
              price_input, price_cached, price_output)
    on public.model_keys to authenticated;
grant update (gateway, base_url, model, api_key, key_hint, spend_limit_usd, use_when, price_input, price_cached,
              price_output, updated_at)
    on public.model_keys to authenticated;
grant delete on public.model_keys to authenticated;

-- Where a job ran: 'own' (the account's key and gateway), 'shared' (a model the operator
-- provides for everyone, if any) or 'vista' (the deployment at TACC).
alter table public.jobs drop constraint if exists jobs_provider_check;
update public.jobs set provider = 'shared' where provider = 'eureka-deepseek';
update public.jobs set provider = 'own' where provider = 'deepseek';
alter table public.jobs add constraint jobs_provider_check check (provider in ('vista', 'shared', 'own'));

-- prover_status.serving is now 'shared', 'vista' or '' (no model of the service's: an account
-- needs its own). fallback_model is no longer used.
update public.prover_status set fallback_model = '', serving = case when serving = 'vista' then 'vista' else '' end;
