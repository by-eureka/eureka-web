-- Run once in the Supabase SQL editor (after schema-workbench.sql).
-- Projects: a named set of a user's saved files, analyzed into snapshots (structured
-- declarations with status and dependencies) that can be shared read-only by link.

create table public.engine_projects (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    name text not null check (length(name) between 1 and 200),
    description text not null default '' check (length(description) <= 5000),
    environment text,
    is_public boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
alter table public.engine_projects enable row level security;
create policy "read own or public projects" on public.engine_projects for select using (auth.uid() = user_id or is_public);
create policy "create own projects" on public.engine_projects for insert with check (auth.uid() = user_id);
create policy "update own projects" on public.engine_projects for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "delete own projects" on public.engine_projects for delete using (auth.uid() = user_id);

create table public.engine_project_files (
    project_id uuid not null references public.engine_projects on delete cascade,
    file_id uuid not null references public.engine_files on delete cascade,
    position integer not null default 0,
    primary key (project_id, file_id)
);
alter table public.engine_project_files enable row level security;
create policy "read project files" on public.engine_project_files for select using (
    exists (select 1 from public.engine_projects p where p.id = project_id and (p.user_id = auth.uid() or p.is_public)));
create policy "edit own project files" on public.engine_project_files for all using (
    exists (select 1 from public.engine_projects p where p.id = project_id and p.user_id = auth.uid()))
    with check (exists (select 1 from public.engine_projects p where p.id = project_id and p.user_id = auth.uid()));

-- Files of a public project are readable with it.
create policy "read files of public projects" on public.engine_files for select using (
    exists (select 1 from public.engine_project_files pf join public.engine_projects p on p.id = pf.project_id
            where pf.file_id = engine_files.id and p.is_public));

create table public.engine_project_snapshots (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references public.engine_projects on delete cascade,
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    created_at timestamptz not null default now(),
    summary jsonb not null,        -- counts: declarations, theorems, sorries, errors, per file
    declarations jsonb not null    -- the analyzed declarations (name, kind, file, lines, signature, type, source, is_sorry, docstring, dependencies, messages)
);
create index engine_project_snapshots_project on public.engine_project_snapshots (project_id, created_at desc);
alter table public.engine_project_snapshots enable row level security;
create policy "read snapshots" on public.engine_project_snapshots for select using (
    exists (select 1 from public.engine_projects p where p.id = project_id and (p.user_id = auth.uid() or p.is_public)));
create policy "create own snapshots" on public.engine_project_snapshots for insert with check (
    auth.uid() = user_id and exists (select 1 from public.engine_projects p where p.id = project_id and p.user_id = auth.uid()));
create policy "delete own snapshots" on public.engine_project_snapshots for delete using (auth.uid() = user_id);
