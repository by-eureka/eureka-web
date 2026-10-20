-- Run once in the Supabase SQL editor.
-- Users submit and read their own jobs; only the worker (service role key) updates them.
create table public.jobs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    created_at timestamptz not null default now(),
    lean text not null check (length(lean) between 1 and 100000),
    theorems text[] not null check (cardinality(theorems) between 1 and 200),
    status text not null default 'queued'
        check (status in ('queued', 'running', 'verified', 'failed')),
    started_at timestamptz,
    finished_at timestamptz,
    proof text,    -- the verified Solution.lean
    log text       -- tail of the harness log
);

alter table public.jobs enable row level security;

-- Who may submit: '*' for every signed-in user, a whole email domain
-- ('utexas.edu') or one address ('someone@gmail.com'). Anyone can sign in.
-- Submissions are open: insert into public.allowed values ('*');
-- To restrict them again, delete the '*' row and list domains instead.
create table public.allowed (entry text primary key check (entry = lower(entry)));
alter table public.allowed enable row level security;  -- no policies: invisible to users

create function public.may_submit() returns boolean
    language sql stable security definer set search_path = '' as $$
    select exists (
        select 1 from public.allowed
        where entry = '*'
           or entry = lower(auth.jwt() ->> 'email')
           or entry = split_part(lower(auth.jwt() ->> 'email'), '@', 2)
    )
$$;

create policy "read own jobs" on public.jobs
    for select using (auth.uid() = user_id);

-- Allowed users may only create queued jobs for themselves; result columns stay empty.
create policy "submit own jobs" on public.jobs
    for insert with check (
        auth.uid() = user_id and public.may_submit() and status = 'queued'
        and proof is null and log is null and started_at is null and finished_at is null
    );

-- No update/delete policies: only the service role (which bypasses RLS) changes rows.

-- Live status updates on the page.
alter publication supabase_realtime add table public.jobs;
