-- Run once in the Supabase SQL editor (after schema-collaboration.sql and schema-workflows.sql).
-- Applied 2026-11-29.
-- A project is a git repository on the server (project_git.py): its Lean files and its
-- informal sources live there, every save and every accepted suggestion is a commit. Supabase
-- keeps what is not in git: who may do what (the existing owner/editor/viewer roles), the
-- requests people make of Eureka in the workbench and their state, the links between a
-- passage of a source and a Lean declaration, and the GitHub repository a project is tied to.

alter table public.engine_projects
    add column repo_ready boolean not null default false,  -- the repository exists on the server
    add column head text,                                  -- commit of the main branch, for live updates
    -- {installation_id, repo: "owner/name", branch, work_branch, pr_number, pr_url, synced_at, error}
    add column github jsonb,
    add column backup boolean not null default true;       -- mirrored to a private repository of the service

-- Something asked of Eureka from the workbench: a workflow on a declaration, a selection, a
-- file or the whole project. A follow-up in the same thread has parent_id. The worker's job
-- does the work on a branch; the result comes back as a suggestion to accept or reject.
create table public.project_requests (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references public.engine_projects on delete cascade,
    parent_id uuid references public.project_requests on delete cascade,
    user_id uuid not null references auth.users on delete cascade,
    author_email text not null default '',
    created_at timestamptz not null default now(),
    workflow text not null,
    -- {kind: declaration | selection | file | project, path, name, from_line, to_line, quote,
    --  source: {path, start, end, quote}}
    scope jsonb not null default '{}',
    prompt text not null default '' check (length(prompt) <= 20000),
    status text not null default 'queued'
        check (status in ('queued', 'running', 'suggested', 'reported', 'accepted', 'rejected', 'failed', 'cancelled')),
    job_id uuid references public.jobs on delete set null,
    base_commit text,      -- main when the request was made
    branch text,           -- eureka/<thread>: the runs of a thread build on one another
    result_commit text,    -- the branch's commit with this run's work
    verified boolean,      -- Lean's kernel accepted the result against the statements at base_commit
    report text,
    resolved_by uuid references auth.users on delete set null,
    resolved_at timestamptz,
    accepted_commit text
);
create index project_requests_project on public.project_requests (project_id, created_at desc);
alter table public.project_requests enable row level security;
create policy "requests: read" on public.project_requests for select
    using (exists (select 1 from public.engine_projects p where p.id = project_id and p.is_public) or public.engine_project_role(project_id) is not null);
-- Written by the git service only (it checks the role, records the commit and queues the job).
alter publication supabase_realtime add table public.project_requests;
alter publication supabase_realtime add table public.engine_projects;

-- A passage of an informal source tied to a Lean declaration.
create table public.project_links (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references public.engine_projects on delete cascade,
    source_path text not null,
    start_offset integer not null,
    end_offset integer not null,
    quote text not null default '' check (length(quote) <= 4000),
    label text not null default '',     -- "Theorem 2.1", as the source numbers it
    decl text not null default '',      -- fully qualified Lean name
    path text not null default '',      -- the Lean file it is in
    request_id uuid references public.project_requests on delete set null,
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    created_at timestamptz not null default now()
);
create index project_links_project on public.project_links (project_id);
alter table public.project_links enable row level security;
create policy "links: read" on public.project_links for select
    using (exists (select 1 from public.engine_projects p where p.id = project_id and p.is_public) or public.engine_project_role(project_id) is not null);
create policy "links: editors write" on public.project_links for insert
    with check (auth.uid() = user_id and public.engine_project_role(project_id) in ('owner', 'editor'));
create policy "links: editors change" on public.project_links for update
    using (public.engine_project_role(project_id) in ('owner', 'editor')) with check (public.engine_project_role(project_id) in ('owner', 'editor'));
create policy "links: editors delete" on public.project_links for delete
    using (public.engine_project_role(project_id) in ('owner', 'editor'));
alter publication supabase_realtime add table public.project_links;

-- Jobs made from a request carry the project; members of the project may read them (the
-- live view of a teammate's request) besides their owner.
alter table public.jobs add column project_id uuid references public.engine_projects on delete set null;
alter table public.jobs add column request_id uuid references public.project_requests on delete set null;
create index jobs_project on public.jobs (project_id) where project_id is not null;
create policy "read jobs of my projects" on public.jobs for select
    using (project_id is not null and public.engine_project_role(project_id) is not null);
create policy "read events of project jobs" on public.job_events for select
    using (exists (select 1 from public.jobs j where j.id = job_events.job_id and j.project_id is not null
                   and public.engine_project_role(j.project_id) is not null));
-- From the browser, jobs are still only the free-standing ones of /app/prove.
drop policy "submit own jobs" on public.jobs;
create policy "submit own jobs" on public.jobs
    for insert with check (
        auth.uid() = user_id and public.may_submit() and status = 'queued'
        and proof is null and log is null and started_at is null and finished_at is null
        and provider is null and model is null and usage is null and cost_usd is null and pool is null
        and progress is null and report is null and result_files is null and harness is null
        and project_id is null and request_id is null
    );

-- The change feed learns the new kinds of event.
alter table public.engine_project_events drop constraint engine_project_events_type_check;
alter table public.engine_project_events add constraint engine_project_events_type_check
    check (type in ('created', 'file_added', 'file_removed', 'file_saved', 'analyzed', 'proved', 'member_added',
                    'member_removed', 'note', 'claim', 'status', 'renamed',
                    'commit', 'request', 'suggestion', 'accepted', 'rejected', 'restored', 'github'));

-- Let kernel-verified proofs and golfs into main without review (off unless the members choose it).
alter table public.engine_projects add column auto_accept boolean not null default false;
