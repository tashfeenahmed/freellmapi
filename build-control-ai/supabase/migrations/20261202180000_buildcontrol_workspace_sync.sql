create table if not exists public.buildcontrol_workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 100),
  join_code text not null unique default replace(gen_random_uuid()::text, '-', ''),
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.buildcontrol_workspace_members (
  workspace_id uuid not null references public.buildcontrol_workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table if not exists public.buildcontrol_workspace_snapshots (
  workspace_id uuid primary key references public.buildcontrol_workspaces(id) on delete cascade,
  revision bigint not null default 0 check (revision >= 0),
  data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table public.buildcontrol_workspaces enable row level security;
alter table public.buildcontrol_workspace_members enable row level security;
alter table public.buildcontrol_workspace_snapshots enable row level security;

create or replace function public.buildcontrol_is_workspace_member(p_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.buildcontrol_workspace_members as member
    where member.workspace_id = p_workspace_id
      and member.user_id = auth.uid()
  );
$$;

revoke all on function public.buildcontrol_is_workspace_member(uuid) from public, anon;
grant execute on function public.buildcontrol_is_workspace_member(uuid) to authenticated;

drop policy if exists "Workspace members can read their workspaces"
  on public.buildcontrol_workspaces;
create policy "Workspace members can read their workspaces"
  on public.buildcontrol_workspaces for select to authenticated
  using (public.buildcontrol_is_workspace_member(id));

drop policy if exists "Workspace members can read membership"
  on public.buildcontrol_workspace_members;
create policy "Workspace members can read membership"
  on public.buildcontrol_workspace_members for select to authenticated
  using (public.buildcontrol_is_workspace_member(workspace_id));

drop policy if exists "Workspace members can read their shared data"
  on public.buildcontrol_workspace_snapshots;
create policy "Workspace members can read their shared data"
  on public.buildcontrol_workspace_snapshots for select to authenticated
  using (public.buildcontrol_is_workspace_member(workspace_id));

revoke all on table public.buildcontrol_workspaces from public, anon, authenticated;
revoke all on table public.buildcontrol_workspace_members from public, anon, authenticated;
revoke all on table public.buildcontrol_workspace_snapshots from public, anon, authenticated;

grant select on public.buildcontrol_workspaces to authenticated;
grant select on public.buildcontrol_workspace_members to authenticated;
grant select on public.buildcontrol_workspace_snapshots to authenticated;

create or replace function public.buildcontrol_create_workspace(p_name text)
returns table (workspace_id uuid, workspace_name text, join_code text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace public.buildcontrol_workspaces%rowtype;
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if p_name is null or char_length(btrim(p_name)) not between 1 and 100 then
    raise exception 'Workspace name must contain 1 to 100 characters' using errcode = '22023';
  end if;

  insert into public.buildcontrol_workspaces (name, created_by)
  values (btrim(p_name), v_user_id)
  returning * into v_workspace;

  insert into public.buildcontrol_workspace_members (workspace_id, user_id, role)
  values (v_workspace.id, v_user_id, 'owner');

  insert into public.buildcontrol_workspace_snapshots (workspace_id, data, updated_by)
  values (
    v_workspace.id,
    jsonb_build_object('companyMode', 'own', 'companyName', v_workspace.name),
    v_user_id
  );

  return query select v_workspace.id, v_workspace.name, v_workspace.join_code;
end;
$$;

create or replace function public.buildcontrol_join_workspace(p_join_code text)
returns table (workspace_id uuid, workspace_name text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_workspace public.buildcontrol_workspaces%rowtype;
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if p_join_code is null or char_length(btrim(p_join_code)) not between 16 and 64 then
    raise exception 'Invalid team join code' using errcode = '22023';
  end if;

  select *
    into v_workspace
    from public.buildcontrol_workspaces
    where join_code = lower(btrim(p_join_code));

  if not found then
    raise exception 'Invalid team join code' using errcode = '22023';
  end if;

  insert into public.buildcontrol_workspace_members (workspace_id, user_id, role)
  values (v_workspace.id, v_user_id, 'member')
  on conflict (workspace_id, user_id) do nothing;

  insert into public.buildcontrol_workspace_snapshots (workspace_id, data, updated_by)
  values (
    v_workspace.id,
    jsonb_build_object('companyMode', 'own', 'companyName', v_workspace.name),
    v_user_id
  )
  on conflict (workspace_id) do nothing;

  return query select v_workspace.id, v_workspace.name;
end;
$$;

create or replace function public.buildcontrol_save_workspace_snapshot(
  p_workspace_id uuid,
  p_expected_revision bigint,
  p_data jsonb
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_revision bigint;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if not public.buildcontrol_is_workspace_member(p_workspace_id) then
    raise exception 'Workspace access denied' using errcode = '42501';
  end if;

  if p_data is null or jsonb_typeof(p_data) <> 'object' or octet_length(p_data::text) > 5000000 then
    raise exception 'Workspace data must be a JSON object smaller than 5 MB' using errcode = '22023';
  end if;

  select revision
    into v_revision
    from public.buildcontrol_workspace_snapshots
    where workspace_id = p_workspace_id
    for update;

  if not found then
    raise exception 'Workspace data was not initialized' using errcode = 'P0002';
  end if;

  if p_expected_revision is null or v_revision is distinct from p_expected_revision then
    raise exception 'Workspace data changed on another device; reload before saving' using errcode = '40001';
  end if;

  update public.buildcontrol_workspace_snapshots
    set data = p_data,
        revision = v_revision + 1,
        updated_by = auth.uid(),
        updated_at = now()
    where workspace_id = p_workspace_id;

  return v_revision + 1;
end;
$$;

revoke all on function public.buildcontrol_create_workspace(text) from public, anon;
revoke all on function public.buildcontrol_join_workspace(text) from public, anon;
revoke all on function public.buildcontrol_save_workspace_snapshot(uuid, bigint, jsonb) from public, anon;

grant execute on function public.buildcontrol_create_workspace(text) to authenticated;
grant execute on function public.buildcontrol_join_workspace(text) to authenticated;
grant execute on function public.buildcontrol_save_workspace_snapshot(uuid, bigint, jsonb) to authenticated;
