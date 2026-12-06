-- Run only in the disposable Supabase fixture. No rows or constraints survive this test.
begin;
insert into auth.users(id, email)
values ('00000000-0000-4000-8000-000000000001', 'membership-owner@example.test');
insert into public.tapis_tokens(username, user_id, access_token, refresh_token, access_expires_at)
values ('membership-owner', '00000000-0000-4000-8000-000000000001', 'fixture', 'fixture', now() + interval '1 hour');
insert into public.engine_projects(id, user_id, name)
values ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'Membership rollback');

-- Force an activity write to fail after the membership write in each RPC.
alter table public.engine_project_events add constraint test_reject_activity check (false) not valid;
set local role authenticated;
set local request.jwt.claims = '{"sub":"00000000-0000-4000-8000-000000000001","email":"membership-owner@example.test"}';
do $$
declare
    project constant uuid := '00000000-0000-4000-8000-000000000002';
    address constant text := 'member@example.test';
    failed_constraint text;
begin
    begin
        perform public.engine_invite_project_member(project, address, 'editor');
        raise exception 'Invite succeeded without its activity entry';
    exception when check_violation then
        get stacked diagnostics failed_constraint = constraint_name;
        if failed_constraint <> 'test_reject_activity' then raise; end if;
    end;
    if exists (select from public.engine_project_members where project_id = project) then
        raise exception 'Failed invite left a member behind';
    end if;

    insert into public.engine_project_members(project_id, email, role) values (project, address, 'editor');
    begin
        perform public.engine_set_project_member_role(project, address, 'viewer');
        raise exception 'Role change succeeded without its activity entry';
    exception when check_violation then
        get stacked diagnostics failed_constraint = constraint_name;
        if failed_constraint <> 'test_reject_activity' then raise; end if;
    end;
    begin
        perform public.engine_remove_project_member(project, address);
        raise exception 'Removal succeeded without its activity entry';
    exception when check_violation then
        get stacked diagnostics failed_constraint = constraint_name;
        if failed_constraint <> 'test_reject_activity' then raise; end if;
    end;
    if not exists (select from public.engine_project_members where project_id = project and email = address and role = 'editor') then
        raise exception 'Failed role change or removal altered the original membership';
    end if;
end;
$$;
rollback;
