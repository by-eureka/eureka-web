-- Run once in the Supabase SQL editor (after schema-projects.sql).
-- Collaboration on projects: members (by email, bound to an account at sign-in), notes and
-- claims on declarations, and a change feed. A member's role is 'editor' (can change the
-- project's files, run analyses, write notes) or 'viewer' (can read and write notes).

create table public.engine_project_members (
    project_id uuid not null references public.engine_projects on delete cascade,
    email text not null check (email = lower(email) and length(email) between 3 and 320),
    user_id uuid references auth.users on delete cascade,
    role text not null default 'editor' check (role in ('editor', 'viewer')),
    invited_by uuid default auth.uid() references auth.users on delete set null,
    created_at timestamptz not null default now(),
    primary key (project_id, email)
);
create index engine_project_members_user on public.engine_project_members (user_id);
alter table public.engine_project_members enable row level security;

-- The caller's role in a project: 'owner', 'editor', 'viewer', or null. Security definer so the
-- policies below can consult projects and members without recursing into their own policies.
create or replace function public.engine_project_role(pid uuid) returns text
language sql stable security definer set search_path = public as $$
    select case
        when exists (select 1 from engine_projects p where p.id = pid and p.user_id = auth.uid()) then 'owner'
        else (select m.role from engine_project_members m
              where m.project_id = pid
                and (m.user_id = auth.uid() or (m.user_id is null and m.email = lower(coalesce(auth.jwt() ->> 'email', ''))))
              limit 1)
    end
$$;

-- Bind pending invitations (by email) to the signed-in account. The app calls this after sign-in.
create or replace function public.engine_claim_memberships() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
    update engine_project_members set user_id = auth.uid()
    where user_id is null and email = lower(coalesce(auth.jwt() ->> 'email', '-'));
    get diagnostics n = row_count;
    return n;
end
$$;

create policy "members: read as member" on public.engine_project_members for select
    using (public.engine_project_role(project_id) is not null);
create policy "members: owner invites" on public.engine_project_members for insert
    with check (public.engine_project_role(project_id) = 'owner' and invited_by = auth.uid());
create policy "members: owner changes" on public.engine_project_members for update
    using (public.engine_project_role(project_id) = 'owner') with check (public.engine_project_role(project_id) = 'owner');
create policy "members: owner removes or member leaves" on public.engine_project_members for delete
    using (public.engine_project_role(project_id) = 'owner' or user_id = auth.uid());

-- Projects, their files and snapshots open up to members.
drop policy "read own or public projects" on public.engine_projects;
-- `user_id = auth.uid()` first: a row inserted in this statement is not yet visible to the
-- (stable) role function, and INSERT ... RETURNING re-checks the select policy.
create policy "read own, shared or public projects" on public.engine_projects for select
    using (user_id = auth.uid() or is_public or public.engine_project_role(id) is not null);
drop policy "update own projects" on public.engine_projects;
create policy "update as owner or editor" on public.engine_projects for update
    using (user_id = auth.uid() or public.engine_project_role(id) = 'editor')
    with check (user_id = auth.uid() or (public.engine_project_role(id) = 'editor' and user_id <> auth.uid()));

drop policy "read project files" on public.engine_project_files;
create policy "read project files" on public.engine_project_files for select
    using (exists (select 1 from public.engine_projects p where p.id = project_id and p.is_public) or public.engine_project_role(project_id) is not null);
drop policy "edit own project files" on public.engine_project_files;
create policy "edit project files as owner or editor" on public.engine_project_files for all
    using (public.engine_project_role(project_id) in ('owner', 'editor'))
    with check (public.engine_project_role(project_id) in ('owner', 'editor'));

drop policy "read snapshots" on public.engine_project_snapshots;
create policy "read snapshots" on public.engine_project_snapshots for select
    using (exists (select 1 from public.engine_projects p where p.id = project_id and p.is_public) or public.engine_project_role(project_id) is not null);
drop policy "create own snapshots" on public.engine_project_snapshots;
create policy "create snapshots as owner or editor" on public.engine_project_snapshots for insert
    with check (auth.uid() = user_id and public.engine_project_role(project_id) in ('owner', 'editor'));

-- Files that belong to a shared project are readable by its members and editable by its editors;
-- editors' saves create versions under their own account (existing insert policy).
create policy "read files of shared projects" on public.engine_files for select using (
    exists (select 1 from public.engine_project_files pf where pf.file_id = engine_files.id
            and public.engine_project_role(pf.project_id) is not null));
-- The owner of a file, for policies on engine_files itself (a policy that queries its own table recurses).
create or replace function public.engine_file_owner(fid uuid) returns uuid
language sql stable security definer set search_path = public as $$ select user_id from engine_files where id = fid $$;
create policy "edit files of projects I edit" on public.engine_files for update using (
    exists (select 1 from public.engine_project_files pf where pf.file_id = engine_files.id
            and public.engine_project_role(pf.project_id) in ('owner', 'editor')))
    with check (user_id = public.engine_file_owner(id));
create policy "read versions of files I can read" on public.engine_file_versions for select using (
    exists (select 1 from public.engine_files f where f.id = file_id));

-- Notes, claims, questions and todos attached to a declaration (or to the project when decl_name is null).
create table public.engine_project_notes (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references public.engine_projects on delete cascade,
    decl_name text,
    kind text not null default 'note' check (kind in ('note', 'claim', 'question', 'todo')),
    body text not null check (length(body) between 1 and 20000),
    status text not null default 'open' check (status in ('open', 'done')),
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    author_email text not null default '',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
create index engine_project_notes_project on public.engine_project_notes (project_id, created_at desc);
alter table public.engine_project_notes enable row level security;
create policy "notes: read" on public.engine_project_notes for select
    using (exists (select 1 from public.engine_projects p where p.id = project_id and p.is_public) or public.engine_project_role(project_id) is not null);
create policy "notes: members write" on public.engine_project_notes for insert
    with check (auth.uid() = user_id and public.engine_project_role(project_id) is not null);
create policy "notes: author or owner edits" on public.engine_project_notes for update
    using (auth.uid() = user_id or public.engine_project_role(project_id) = 'owner')
    with check (auth.uid() = user_id or public.engine_project_role(project_id) = 'owner');
create policy "notes: author or owner deletes" on public.engine_project_notes for delete
    using (auth.uid() = user_id or public.engine_project_role(project_id) = 'owner');

-- The change feed: who did what, when. Written by the app alongside each action.
create table public.engine_project_events (
    id bigint generated always as identity primary key,
    project_id uuid not null references public.engine_projects on delete cascade,
    user_id uuid not null default auth.uid() references auth.users on delete cascade,
    actor_email text not null default '',
    type text not null check (type in ('created', 'file_added', 'file_removed', 'file_saved', 'analyzed', 'proved', 'member_added', 'member_removed', 'note', 'claim', 'status', 'renamed')),
    payload jsonb not null default '{}'::jsonb,
    created_at timestamptz not null default now()
);
create index engine_project_events_project on public.engine_project_events (project_id, id desc);
alter table public.engine_project_events enable row level security;
create policy "events: read" on public.engine_project_events for select
    using (exists (select 1 from public.engine_projects p where p.id = project_id and p.is_public) or public.engine_project_role(project_id) is not null);
create policy "events: members write" on public.engine_project_events for insert
    with check (auth.uid() = user_id and public.engine_project_role(project_id) is not null);

-- Live updates on the project page.
alter publication supabase_realtime add table public.engine_project_notes;
alter publication supabase_realtime add table public.engine_project_events;
alter publication supabase_realtime add table public.engine_project_members;
