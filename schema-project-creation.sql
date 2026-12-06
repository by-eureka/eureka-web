-- Apply after schema-project-file-edits.sql.
-- The picker supplies one UUID per new project. A retry after a lost response
-- returns the committed selection; a failed selection rolls back the project and events.
create or replace function public.engine_create_project(pid uuid, project_name text, details text, env text, file_ids uuid[])
returns public.engine_projects language plpgsql security invoker set search_path = '' as $$
declare
    project public.engine_projects%rowtype;
    selected uuid[];
begin
    select array(select fid from unnest(file_ids) with ordinality as f(fid, pos)
                 group by fid order by min(pos)) into selected;
    insert into public.engine_projects(id, name, description, environment) values (pid, project_name, details, env)
        on conflict (id) do nothing returning * into project;
    if not found then
        select * into strict project from public.engine_projects where id = pid and user_id = auth.uid();
        if project.name is distinct from project_name or project.description is distinct from details
           or project.environment is distinct from env or selected is distinct from
               array(select file_id from public.engine_project_files where project_id = pid order by position) then
            raise exception 'This project was already saved with different details. Reopen it from Projects.';
        end if;
        return project;
    end if;
    insert into public.engine_project_events(project_id, actor_email, type, payload)
        values (pid, lower(coalesce(auth.jwt() ->> 'email', '')), 'created', jsonb_build_object('name', project_name));
    perform public.engine_edit_project_files(pid,
        (select coalesce(jsonb_agg(jsonb_build_object('id', fid) order by pos), '[]'::jsonb)
         from unnest(selected) with ordinality as f(fid, pos)), true);
    return project;
end;
$$;
revoke all on function public.engine_create_project(uuid, text, text, text, uuid[]) from public, anon;
grant execute on function public.engine_create_project(uuid, text, text, text, uuid[]) to authenticated;
