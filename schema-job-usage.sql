-- Apply after schema-models.sql and schema-workflows.sql, before deploying the updated worker.
-- A replay of a terminal job must preserve both the first result and its account counters.
begin;
alter table public.jobs add column if not exists usage_delivery_id uuid;

create or replace function public.finish_personal_job(job_id uuid, delivery_id uuid, result jsonb, model_error text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
    saved public.jobs;
    owner_id uuid;
begin
    saved := jsonb_populate_record(null::public.jobs, result);
    if delivery_id is null or saved.status is null or saved.status not in ('verified', 'reported', 'failed', 'cancelled')
       or saved.finished_at is null or jsonb_typeof(saved.usage) is distinct from 'object' then
        raise exception 'Expected a terminal job result and its usage';
    end if;
    update public.jobs set status = saved.status, finished_at = saved.finished_at,
        log = saved.log, proof = saved.proof, report = saved.report, result_files = saved.result_files,
        harness = saved.harness, usage = saved.usage, cost_usd = saved.cost_usd, usage_delivery_id = delivery_id
    where id = job_id and provider = 'own' and status = 'running'
    returning user_id into owner_id;
    if not found then
        -- The original caller may still need to hand its result to the project.
        return exists (select 1 from public.jobs where id = job_id and provider = 'own'
                       and status = saved.status and usage_delivery_id = delivery_id);
    end if;
    perform public.model_key_add_usage(owner_id, 'own', (saved.usage->>'input_tokens')::bigint,
        (saved.usage->>'cached_input_tokens')::bigint, (saved.usage->>'output_tokens')::bigint,
        (saved.usage->>'reasoning_tokens')::bigint, coalesce(saved.cost_usd, 0), model_error);
    return true;
end
$$;
revoke all on function public.finish_personal_job(uuid, uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.finish_personal_job(uuid, uuid, jsonb, text) to service_role;
commit;
