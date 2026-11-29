-- Run once in the Supabase SQL editor (after schema-live.sql). Applied 2026-11-29.
-- The dev harness (~/eureka-dev): Lean workflows beyond proving (draft, formalize,
-- autoformalize, review, diagnose, learn, refactor, golf, disprove, checkpoint, guided
-- prove), projects of several Lean files, whole papers as the informal source, one sandbox
-- per agent (a TACC pod, or a container on the server), and a DeepSeek key the service
-- itself provides.

-- What a job asks for. `lean` stays the primary file (what single-file jobs always were).
alter table public.jobs
    add column workflow text not null default 'autoprove'
        check (workflow in ('autoprove', 'prove', 'disprove', 'checkpoint', 'draft', 'formalize',
                            'autoformalize', 'review', 'diagnose', 'learn', 'refactor', 'golf')),
    -- Inputs beyond `lean` and `theorems`, all optional:
    --   files:  [{path, content}]  the Lean files of a project (the primary file included)
    --   prompt: the informal claim or the instructions for the workflow
    --   paper:  {arxiv, name, text}  an arXiv id the worker fetches, or the text itself
    --   refute: the theorem to negate in a disprove job with several theorems
    add column spec jsonb check (spec is null or length(spec::text) <= 2000000),
    -- What came back besides `proof`:
    add column report text,          -- the agent's written report (finish_report)
    add column result_files jsonb,   -- [{path, content}]: the verified project files, or the
                                     -- candidate a report or an unfinished run left behind
    add column harness text;         -- the harness and Lean version that ran it

-- Drafting from a prompt and reviewing a file name no theorems.
alter table public.jobs drop constraint jobs_theorems_check;
alter table public.jobs add constraint jobs_theorems_check check (cardinality(theorems) between 0 and 200);

-- 'reported': the workflow ended with a report (a draft, a review, an inconclusive search)
-- rather than a kernel-checked proof.
alter table public.jobs drop constraint jobs_status_check;
alter table public.jobs add constraint jobs_status_check
    check (status in ('queued', 'running', 'verified', 'reported', 'failed', 'cancelled'));

-- 'eureka-deepseek': DeepSeek's API with the key the service provides for everyone
-- ('deepseek' remains a user's own key).
alter table public.jobs drop constraint jobs_provider_check;
alter table public.jobs add constraint jobs_provider_check
    check (provider in ('vista', 'deepseek', 'eureka-deepseek'));
-- jobs.pool: 'tapis' now means one TACC pod per agent, 'local' one container per agent on the server.

drop policy "submit own jobs" on public.jobs;
create policy "submit own jobs" on public.jobs
    for insert with check (
        auth.uid() = user_id and public.may_submit() and status = 'queued'
        and proof is null and log is null and started_at is null and finished_at is null
        and provider is null and model is null and usage is null and cost_usd is null and pool is null
        and progress is null and report is null and result_files is null and harness is null
    );

-- The status bar: which model credentials serve jobs right now and where the sandboxes run.
alter table public.prover_status
    add column serving text not null default '',         -- 'eureka-deepseek', 'vista' or '' (jobs wait)
    add column serving_detail text not null default '',  -- in words: the model, the key, today's spend
    add column harness text not null default '',         -- e.g. 'dev 8e3eca7'
    add column lean text not null default '';            -- e.g. 'Lean 4.35.0'

-- What each account may use of the service's model key in all (shown beside the user's own use).
alter table public.prover_status add column user_credit_usd numeric(10, 2);
