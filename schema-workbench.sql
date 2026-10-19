-- Run once in the Supabase SQL editor (after schema.sql and schema-engine.sql).
-- Tables behind the Lean workbench at /tools/: the history of API runs, saved files and
-- their versions. Runs are written by the gateway (service role) for signed-in users and
-- API-key owners; users read and delete their own. Files are owned and edited by users.

create table public.engine_runs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users on delete cascade,
    created_at timestamptz not null default now(),
    tool text not null,
    environment text,
    source text not null check (source in ('web', 'api_key', 'admin')),
    key_id uuid references public.engine_api_keys on delete set null,
    status text not null check (status in ('ok', 'user_error', 'internal_error', 'error')),
    error_type text,
    okay boolean,                 -- the tool's okay field, when it has one
    duration_ms integer not null default 0,
    queue_ms integer not null default 0,
    request jsonb not null,       -- the arguments as sent (content included)
    response jsonb not null,      -- the response body
    truncated boolean not null default false,   -- request/response cut down by the gateway (size)
    request_id uuid
);
create index engine_runs_user_time on public.engine_runs (user_id, created_at desc);
create index engine_runs_user_tool on public.engine_runs (user_id, tool, created_at desc);

alter table public.engine_runs enable row level security;
create policy "read own runs" on public.engine_runs for select using (auth.uid() = user_id);
create policy "delete own runs" on public.engine_runs for delete using (auth.uid() = user_id);
-- No insert/update policies: only the gateway (service role) writes.

create table public.engine_files (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    name text not null check (length(name) between 1 and 200),
    content text not null default '' check (length(content) <= 500000),
    environment text,
    is_public boolean not null default false,   -- readable by anyone with the link
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
create index engine_files_user_updated on public.engine_files (user_id, updated_at desc);

alter table public.engine_files enable row level security;
create policy "read own or public files" on public.engine_files for select using (auth.uid() = user_id or is_public);
create policy "create own files" on public.engine_files for insert with check (auth.uid() = user_id);
create policy "update own files" on public.engine_files for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "delete own files" on public.engine_files for delete using (auth.uid() = user_id);

-- Every save of a file keeps the previous content.
create table public.engine_file_versions (
    id uuid primary key default gen_random_uuid(),
    file_id uuid not null references public.engine_files on delete cascade,
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    content text not null check (length(content) <= 500000),
    created_at timestamptz not null default now()
);
create index engine_file_versions_file on public.engine_file_versions (file_id, created_at desc);

alter table public.engine_file_versions enable row level security;
create policy "read own versions" on public.engine_file_versions for select using (auth.uid() = user_id);
create policy "create own versions" on public.engine_file_versions for insert with check (auth.uid() = user_id);
create policy "delete own versions" on public.engine_file_versions for delete using (auth.uid() = user_id);

-- Live updates for the runs table on the workbench.
alter publication supabase_realtime add table public.engine_runs;
