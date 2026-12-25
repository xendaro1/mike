-- Migration date: 2026-12-25
--
-- A queued playbook import carries the organization chosen while it was
-- enqueued. The service-role worker bypasses RLS, so a direct insert could
-- still use that stale id after the importer left the organization.
--
-- Serialize creation with organization departure: both operations lock the
-- organization first, then membership. If departure commits first this
-- function returns false; if creation obtains the locks first, its write
-- precedes the revocation. Hand-authored organization playbooks use the same
-- boundary; personal creation and replacement imports keep their existing
-- persistence paths.

create or replace function public.create_org_playbook(
  p_id uuid,
  p_user_id uuid,
  p_org_id uuid,
  p_name text,
  p_description text,
  p_content_json jsonb,
  p_visibility text,
  p_source_filename text,
  p_source_storage_key text,
  p_import_model text,
  p_created_at timestamptz,
  p_updated_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1
    from public.organizations o
   where o.id = p_org_id
     and o.kind = 'team'
     and o.deleted_at is null
   for share;
  if not found then
    return false;
  end if;

  perform 1
    from public.org_members m
   where m.org_id = p_org_id
     and m.user_id = p_user_id
   for share;
  if not found then
    return false;
  end if;

  insert into public.playbooks (
    id,
    user_id,
    org_id,
    name,
    description,
    content_json,
    visibility,
    source_filename,
    source_storage_key,
    import_model,
    created_at,
    updated_at
  ) values (
    p_id,
    p_user_id,
    p_org_id,
    p_name,
    p_description,
    p_content_json,
    p_visibility,
    p_source_filename,
    p_source_storage_key,
    p_import_model,
    p_created_at,
    p_updated_at
  );
  return true;
end;
$$;

revoke all on function public.create_org_playbook(
  uuid, uuid, uuid, text, text, jsonb, text, text, text, text, timestamptz, timestamptz
) from public, anon, authenticated;
grant execute on function public.create_org_playbook(
  uuid, uuid, uuid, text, text, jsonb, text, text, text, text, timestamptz, timestamptz
) to service_role;
