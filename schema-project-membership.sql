-- Apply after schema-collaboration.sql and schema-lockdown.sql, before updating the portal.
-- Each membership change and its activity entry commit together under the caller's policies.
create or replace function public.engine_invite_project_member(pid uuid, address text, member_role text)
returns public.engine_project_members language plpgsql security invoker set search_path = '' as $$
declare
    member public.engine_project_members%rowtype;
begin
    insert into public.engine_project_members(project_id, email, role)
        values (pid, lower(trim(address)), member_role) returning * into member;
    insert into public.engine_project_events(project_id, actor_email, type, payload)
        values (pid, lower(auth.jwt() ->> 'email'), 'member_added',
                jsonb_build_object('email', member.email, 'role', member.role));
    return member;
end;
$$;

create or replace function public.engine_set_project_member_role(pid uuid, address text, member_role text)
returns void language sql security invoker set search_path = '' as $$
    with changed as (
        update public.engine_project_members set role = member_role
        where project_id = pid and email = lower(trim(address)) and role is distinct from member_role
        returning email, role
    )
    insert into public.engine_project_events(project_id, actor_email, type, payload)
        select pid, lower(auth.jwt() ->> 'email'), 'member_added',
               jsonb_build_object('email', email, 'role', role, 'changed', true)
        from changed;
$$;

create or replace function public.engine_remove_project_member(pid uuid, address text)
returns void language sql security invoker set search_path = '' as $$
    -- The event and the delete share a statement snapshot. A member leaving may still
    -- record their own departure. Repeating the delete returns no row to record.
    with removed as (
        delete from public.engine_project_members
        where project_id = pid and email = lower(trim(address))
        returning email, user_id
    )
    insert into public.engine_project_events(project_id, actor_email, type, payload)
        select pid, lower(auth.jwt() ->> 'email'), 'member_removed',
               jsonb_build_object('email', email, 'left', coalesce(user_id = auth.uid(), false) or email = lower(auth.jwt() ->> 'email'))
        from removed;
$$;

revoke all on function public.engine_invite_project_member(uuid, text, text),
    public.engine_set_project_member_role(uuid, text, text),
    public.engine_remove_project_member(uuid, text) from public, anon;
grant execute on function public.engine_invite_project_member(uuid, text, text),
    public.engine_set_project_member_role(uuid, text, text),
    public.engine_remove_project_member(uuid, text) to authenticated;
