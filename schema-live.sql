-- Run once in the Supabase SQL editor (after schema-byok.sql).
-- Live view of a prover job: worker.py streams the harness trace (model turns, tool calls,
-- BEAM checks, submissions, verification) into job_events as it happens and keeps a summary
-- of the current state in jobs.progress. Users read the events of their own jobs, live.

create table public.job_events (
    job_id uuid not null references public.jobs on delete cascade,
    seq int not null,                 -- line number in the harness trace (dedupes re-reads)
    ts timestamptz not null,
    attempt text,                     -- attempt-000001, or 'harness'
    event text not null,              -- attempt_start, model_start, model, tool_start, tool, submit, ...
    turn int,
    data jsonb not null default '{}', -- the event's other fields, long strings trimmed
    primary key (job_id, seq)
);
alter table public.job_events enable row level security;
create policy "read events of own jobs" on public.job_events
    for select using (exists (select 1 from public.jobs j where j.id = job_events.job_id and j.user_id = auth.uid()));
-- No insert/update/delete policies: only the worker (service role) writes.
alter publication supabase_realtime add table public.job_events;

alter table public.jobs add column progress jsonb;   -- live summary, see worker.py progress_record()

drop policy "submit own jobs" on public.jobs;
create policy "submit own jobs" on public.jobs
    for insert with check (
        auth.uid() = user_id and public.may_submit() and status = 'queued'
        and proof is null and log is null and started_at is null and finished_at is null
        and provider is null and model is null and usage is null and cost_usd is null and pool is null
        and progress is null
    );

-- Search tools (tools/retrieval in the harness): whether the prover offers them, and per job
-- whether the run had them.
alter table public.prover_status add column retrieval boolean not null default false, add column retrieval_detail text not null default '';
alter table public.jobs add column retrieval boolean;

-- Stopping a job from the site: the owner may set cancel_requested_at on a queued or running job
-- (the only column users can update); the worker stops the run and marks the job 'cancelled'.
alter table public.jobs add column cancel_requested_at timestamptz;
alter table public.jobs drop constraint jobs_status_check;
alter table public.jobs add constraint jobs_status_check
    check (status in ('queued', 'running', 'verified', 'failed', 'cancelled'));
revoke update on public.jobs from anon, authenticated;
grant update (cancel_requested_at) on public.jobs to authenticated;
create policy "stop own jobs" on public.jobs
    for update using (auth.uid() = user_id and status in ('queued', 'running'))
    with check (auth.uid() = user_id and cancel_requested_at is not null);

-- Up to 200 theorems per job (was 20).
alter table public.jobs drop constraint jobs_theorems_check;
alter table public.jobs add constraint jobs_theorems_check check (cardinality(theorems) between 1 and 200);
