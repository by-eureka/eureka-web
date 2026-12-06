-- Apply after schema-repos.sql. A job can finish before the worker opens its Git project.
begin;

create or replace function public.sync_prestart_project_result() returns trigger
language plpgsql set search_path = '' as $$
begin
    update public.project_requests
       set status = new.status, verified = false,
           report = case when new.status = 'failed' then right(new.log, 1500) end
     where id = new.request_id and project_id = new.project_id
       and (job_id is null or job_id = new.id) and status in ('queued', 'running');
    return null;
end
$$;

create or replace trigger sync_prestart_project_result
after update of status on public.jobs for each row
when (old.status = 'queued' and new.status in ('cancelled', 'failed')
      and new.started_at is null and new.request_id is not null)
execute function public.sync_prestart_project_result();

-- Repair threads left pending by a worker running before this migration.
update public.project_requests r
   set status = j.status, verified = false,
       report = case when j.status = 'failed' then right(j.log, 1500) end
  from public.jobs j
 where r.id = j.request_id and r.project_id = j.project_id
   and (r.job_id is null or r.job_id = j.id) and r.status in ('queued', 'running')
   and j.started_at is null and j.status in ('cancelled', 'failed');

commit;
