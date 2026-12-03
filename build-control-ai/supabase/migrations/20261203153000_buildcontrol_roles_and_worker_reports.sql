create table if not exists public.buildcontrol_worker_reports (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.buildcontrol_workspaces(id) on delete cascade,
  submitted_by uuid not null references auth.users(id) on delete cascade,
  employee_id text not null check (char_length(btrim(employee_id)) between 1 and 200),
  assignment_id text,
  project_name text,
  report_type text not null check (report_type in ('daily', 'progress', 'material', 'problem')),
  detail text not null check (char_length(btrim(detail)) between 1 and 1200),
  reported_progress integer check (reported_progress between 0 and 100),
  movement_kind text,
  material_id text,
  quantity numeric,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  review_note text,
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.buildcontrol_worker_reports enable row level security;

create or replace function public.buildcontrol_is_workspace_owner(p_workspace_id uuid)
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
      and member.role = 'owner'
  );
$$;

revoke all on function public.buildcontrol_is_workspace_owner(uuid) from public, anon;
grant execute on function public.buildcontrol_is_workspace_owner(uuid) to authenticated;

drop policy if exists "Owners can read worker reports"
  on public.buildcontrol_worker_reports;
create policy "Owners can read worker reports"
  on public.buildcontrol_worker_reports for select to authenticated
  using (public.buildcontrol_is_workspace_owner(workspace_id));

drop policy if exists "Members can read own worker reports"
  on public.buildcontrol_worker_reports;
create policy "Members can read own worker reports"
  on public.buildcontrol_worker_reports for select to authenticated
  using (submitted_by = auth.uid());

revoke all on table public.buildcontrol_worker_reports from public, anon;
grant select on public.buildcontrol_worker_reports to authenticated;

create or replace function public.buildcontrol_submit_worker_report(
  p_workspace_id uuid,
  p_employee_id text,
  p_assignment_id text,
  p_project_name text,
  p_report_type text,
  p_detail text,
  p_reported_progress integer,
  p_movement_kind text,
  p_material_id text,
  p_quantity numeric
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_report_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if not public.buildcontrol_is_workspace_member(p_workspace_id) then
    raise exception 'Workspace access denied' using errcode = '42501';
  end if;
  if p_employee_id is null or char_length(btrim(p_employee_id)) not between 1 and 200
     or p_detail is null or char_length(btrim(p_detail)) not between 1 and 1200
     or p_report_type not in ('daily', 'progress', 'material', 'problem') then
    raise exception 'Invalid worker report' using errcode = '22023';
  end if;
  if p_reported_progress is not null and p_reported_progress not between 0 and 100 then
    raise exception 'Invalid progress' using errcode = '22023';
  end if;
  if p_quantity is not null and p_quantity <= 0 then
    raise exception 'Invalid quantity' using errcode = '22023';
  end if;

  insert into public.buildcontrol_worker_reports (
    workspace_id, submitted_by, employee_id, assignment_id, project_name,
    report_type, detail, reported_progress, movement_kind, material_id, quantity
  )
  values (
    p_workspace_id, auth.uid(), btrim(p_employee_id), nullif(btrim(coalesce(p_assignment_id, '')),
      ''), nullif(btrim(coalesce(p_project_name, '')), ''), p_report_type, btrim(p_detail),
    p_reported_progress,
    nullif(btrim(coalesce(p_movement_kind, '')), ''),
    nullif(btrim(coalesce(p_material_id, '')), ''),
    p_quantity
  )
  returning id into v_report_id;

  return v_report_id;
end;
$$;

create or replace function public.buildcontrol_review_worker_report(
  p_report_id uuid,
  p_status text,
  p_review_note text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
begin
  if p_status not in ('approved', 'rejected') then
    raise exception 'Invalid review status' using errcode = '22023';
  end if;

  select workspace_id into v_workspace_id
  from public.buildcontrol_worker_reports
  where id = p_report_id;

  if v_workspace_id is null then
    raise exception 'Worker report not found' using errcode = 'P0002';
  end if;
  if not public.buildcontrol_is_workspace_owner(v_workspace_id) then
    raise exception 'Owner access required' using errcode = '42501';
  end if;

  update public.buildcontrol_worker_reports
  set status = p_status,
      review_note = nullif(btrim(coalesce(p_review_note, '')), ''),
      reviewed_by = auth.uid(),
      reviewed_at = now()
  where id = p_report_id;
end;
$$;

revoke all on function public.buildcontrol_submit_worker_report(uuid, text, text, text, text, text, integer, text, text, numeric) from public, anon;
revoke all on function public.buildcontrol_review_worker_report(uuid, text, text) from public, anon;
grant execute on function public.buildcontrol_submit_worker_report(uuid, text, text, text, text, text, integer, text, text, numeric) to authenticated;
grant execute on function public.buildcontrol_review_worker_report(uuid, text, text) to authenticated;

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
  if not public.buildcontrol_is_workspace_owner(p_workspace_id) then
    raise exception 'Owner access required; member accounts are read-only and must submit worker reports' using errcode = '42501';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' or octet_length(p_data::text) > 5000000 then
    raise exception 'Workspace data must be a JSON object smaller than 5 MB' using errcode = '22023';
  end if;
  select revision into v_revision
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

revoke all on function public.buildcontrol_save_workspace_snapshot(uuid, bigint, jsonb) from public, anon;
grant execute on function public.buildcontrol_save_workspace_snapshot(uuid, bigint, jsonb) to authenticated;
