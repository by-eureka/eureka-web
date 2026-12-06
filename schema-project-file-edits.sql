-- Apply after schema-repos.sql. Existing saved-file projects keep their file IDs.
alter table public.engine_project_files add column if not exists source_repo_file text;
create unique index if not exists engine_project_file_source
    on public.engine_project_files (project_id, source_repo_file) where source_repo_file is not null;

-- A retry of an append reuses the attachment. Replacing a selection also updates its order.
create or replace function public.engine_edit_project_files(pid uuid, entries jsonb, replace_selection boolean default false)
returns void language plpgsql security invoker set search_path = '' as $$
declare
    project public.engine_projects%rowtype;
    entry jsonb;
    fid uuid;
    fname text;
    source_id text;
    kept uuid[] := '{}';
    pos integer;
    removed record;
    actor text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
    select * into project from public.engine_projects where id = pid for update;
    if not found or coalesce(public.engine_project_role(pid), '') not in ('owner', 'editor') then
        raise exception 'Project is unavailable for editing';
    end if;
    if project.repo_ready then
        raise exception 'This project now stores its files in Git. Refresh the project.';
    end if;
    if jsonb_typeof(entries) is distinct from 'array' then
        raise exception 'Expected a file selection';
    end if;
    select coalesce(max(position), -1) + 1 into pos from public.engine_project_files where project_id = pid;
    for entry in select value from jsonb_array_elements(entries) loop
        source_id := entry ->> 'source';
        if source_id is null then
            select id, name into strict fid, fname from public.engine_files where id = (entry ->> 'id')::uuid;
        else
            select file_id into fid from public.engine_project_files where project_id = pid and source_repo_file = source_id;
            if fid is null then
                insert into public.engine_files(name, content, environment)
                    values (entry ->> 'name', entry ->> 'content', project.environment) returning id, name into fid, fname;
                if entry ->> 'content' <> '' then
                    insert into public.engine_file_versions(file_id, content) values (fid, entry ->> 'content');
                end if;
            end if;
        end if;
        if fid = any(kept) then continue; end if;
        if replace_selection then pos := cardinality(kept); end if;
        kept := array_append(kept, fid);
        insert into public.engine_project_files(project_id, file_id, position, source_repo_file)
            values (pid, fid, pos, source_id) on conflict (project_id, file_id) do nothing;
        if found then
            pos := pos + 1;
            insert into public.engine_project_events(project_id, actor_email, type, payload)
                values (pid, actor, 'file_added', jsonb_build_object('file_id', fid, 'name', fname));
        elsif replace_selection then
            update public.engine_project_files set position = pos where project_id = pid and file_id = fid;
        end if;
    end loop;
    if replace_selection then
        for removed in delete from public.engine_project_files where project_id = pid and not (file_id = any(kept)) returning file_id loop
            select name into fname from public.engine_files where id = removed.file_id;
            insert into public.engine_project_events(project_id, actor_email, type, payload)
                values (pid, actor, 'file_removed', jsonb_build_object('file_id', removed.file_id, 'name', fname));
        end loop;
    end if;
end;
$$;
revoke all on function public.engine_edit_project_files(uuid, jsonb, boolean) from public, anon;
grant execute on function public.engine_edit_project_files(uuid, jsonb, boolean) to authenticated;

-- Create the personal file, initial version and attachment together for a saved-file project.
create or replace function public.engine_create_attached_file(pid uuid, filename text, body text, env text)
returns public.engine_files language plpgsql security invoker set search_path = '' as $$
declare
    file public.engine_files%rowtype;
begin
    insert into public.engine_files(name, content, environment) values (filename, body, env) returning * into file;
    if body <> '' then insert into public.engine_file_versions(file_id, content) values (file.id, body); end if;
    perform public.engine_edit_project_files(pid, jsonb_build_array(jsonb_build_object('id', file.id)));
    return file;
end;
$$;
revoke all on function public.engine_create_attached_file(uuid, text, text, text) from public, anon;
grant execute on function public.engine_create_attached_file(uuid, text, text, text) to authenticated;
