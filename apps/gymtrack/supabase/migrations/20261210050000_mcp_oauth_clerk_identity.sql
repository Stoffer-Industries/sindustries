-- GymTrack MCP OAuth — Clerk identity repair (task ad77df27, design M6).
--
-- Task: ad77df27-d1d9-463c-a3df-ed5bdc8fa95e
--       "gymtrack-mcp /oauth/register throws 500, blocking all agent OAuth logins"
-- Design: docs/specs/gymtrack-mcp-oauth-register-500-tech-design.md
--         (section "Amendment 2026-12-10 — M6: the Clerk identity defect found
--          while closing AC3")
--
-- Phase 2 (`20260922000300_repoint_mcp_oauth_fk.sql`) repointed `user_id` at
-- `public.profiles(id)` and promoted `clerk_user_id text` to NOT NULL on
-- `gymtrack_oauth_consents`, `gymtrack_oauth_authorization_codes` and
-- `gymtrack_oauth_tokens`. The MCP service still wrote the pre-Clerk identity
-- shape, so every consent / code / token write failed and no agent could
-- complete `openclaw mcp login gymtrack`.
--
-- The service-side repair (M6) resolves the caller to a `public.profiles` row
-- with a USER-scoped, RLS-enforced read and writes BOTH `user_id` and
-- `clerk_user_id` on all three OAuth row types. This migration closes the two
-- database-side gaps that the service cannot close by itself:
--
--   1. `gymtrack_consume_oauth_authorization_code` already returned the whole
--      row (`to_jsonb(v_code)`), so `clerk_user_id` was ALREADY present in the
--      returned jsonb. The function is recreated only to make that contract
--      explicit and to re-establish the grants the drop removes - the consume
--      function was NOT the gap.
--   2. `gymtrack_rotate_oauth_refresh_token` is the real gap: it inserts the
--      pre-Clerk column set, so the rotated row violates the NOT NULL
--      constraint (or carries a null subject) and every refresh grant fails.
--
-- No new column, no new table, no new index: the columns and the NOT NULL
-- constraints already exist.

----------------------------------------------------------------------
-- 1) gymtrack_consume_oauth_authorization_code — return clerk_user_id
----------------------------------------------------------------------
-- Drop + recreate. The function returns `to_jsonb(v_code)` where `v_code` is
-- `public.gymtrack_oauth_authorization_codes%rowtype`, so the returned jsonb
-- carries every column of the table — including `clerk_user_id`, which Phase 2
-- added. The recreate makes that contract explicit and re-establishes the
-- grants a drop removes.

drop function if exists public.gymtrack_consume_oauth_authorization_code(text, text, text, timestamptz);

create function public.gymtrack_consume_oauth_authorization_code(
  p_code_hash text,
  p_client_id text,
  p_redirect_uri text,
  p_consumed_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code public.gymtrack_oauth_authorization_codes%rowtype;
begin
  update public.gymtrack_oauth_authorization_codes
     set consumed_at = p_consumed_at
   where code_hash = p_code_hash
     and client_id = p_client_id
     and redirect_uri = p_redirect_uri
     and consumed_at is null
     and revoked_at is null
     and expires_at > p_consumed_at
   returning * into v_code;

  if not found then
    return null;
  end if;

  -- The whole row, so the caller sees `user_id` AND `clerk_user_id`.
  return to_jsonb(v_code);
end;
$$;

revoke all on function public.gymtrack_consume_oauth_authorization_code(text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.gymtrack_consume_oauth_authorization_code(text, text, text, timestamptz) to service_role;

----------------------------------------------------------------------
-- 2) gymtrack_rotate_oauth_refresh_token — carry clerk_user_id forward
----------------------------------------------------------------------
-- Same signature and same return type, so `create or replace` keeps the
-- function's identity, grants and privileges. Only the inserted column set
-- changes: the rotated token row inherits the Clerk subject of the row it
-- replaces.

create or replace function public.gymtrack_rotate_oauth_refresh_token(
  p_refresh_token_hash text,
  p_client_id text,
  p_rotated_at timestamptz,
  p_next_access_token_hash text,
  p_next_refresh_token_hash text,
  p_next_access_token_expires_at timestamptz,
  p_next_refresh_token_expires_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_source public.gymtrack_oauth_tokens%rowtype;
  v_consent public.gymtrack_oauth_consents%rowtype;
  v_next public.gymtrack_oauth_tokens%rowtype;
begin
  select *
    into v_source
    from public.gymtrack_oauth_tokens
   where refresh_token_hash = p_refresh_token_hash
     and client_id = p_client_id
   limit 1
   for update;

  if not found then
    return jsonb_build_object('status', 'invalid');
  end if;

  select *
    into v_consent
    from public.gymtrack_oauth_consents
   where id = v_source.consent_id
   limit 1
   for update;

  if not found or v_consent.revoked_at is not null then
    update public.gymtrack_oauth_tokens
       set revoked_at = coalesce(revoked_at, p_rotated_at),
           revocation_reason = coalesce(revocation_reason, 'consent_revoked')
     where consent_id = v_source.consent_id
       and revoked_at is null;

    update public.gymtrack_oauth_authorization_codes
       set revoked_at = coalesce(revoked_at, p_rotated_at)
     where consent_id = v_source.consent_id
       and revoked_at is null;

    return jsonb_build_object(
      'status',
      'consent_revoked',
      'source_token',
      to_jsonb(v_source),
      'consent',
      coalesce(to_jsonb(v_consent), 'null'::jsonb)
    );
  end if;

  if v_source.revoked_at is not null or v_source.rotated_at is not null then
    update public.gymtrack_oauth_consents
       set revoked_at = coalesce(revoked_at, p_rotated_at)
     where id = v_source.consent_id
       and revoked_at is null;

    update public.gymtrack_oauth_tokens
       set revoked_at = coalesce(revoked_at, p_rotated_at),
           revocation_reason = coalesce(revocation_reason, 'refresh_replay_detected')
     where family_id = v_source.family_id
       and revoked_at is null;

    update public.gymtrack_oauth_authorization_codes
       set revoked_at = coalesce(revoked_at, p_rotated_at)
     where consent_id = v_source.consent_id
       and revoked_at is null;

    select *
      into v_consent
      from public.gymtrack_oauth_consents
     where id = v_source.consent_id
     limit 1;

    return jsonb_build_object(
      'status',
      'replayed',
      'source_token',
      to_jsonb(v_source),
      'consent',
      to_jsonb(v_consent)
    );
  end if;

  if v_source.refresh_token_expires_at <= p_rotated_at then
    return jsonb_build_object(
      'status',
      'expired',
      'source_token',
      to_jsonb(v_source),
      'consent',
      to_jsonb(v_consent)
    );
  end if;

  insert into public.gymtrack_oauth_tokens (
    consent_id,
    user_id,
    clerk_user_id,
    client_id,
    scope,
    family_id,
    parent_token_id,
    access_token_hash,
    refresh_token_hash,
    access_token_expires_at,
    refresh_token_expires_at
  )
  values (
    v_source.consent_id,
    v_source.user_id,
    v_source.clerk_user_id,
    v_source.client_id,
    v_source.scope,
    v_source.family_id,
    v_source.id,
    p_next_access_token_hash,
    p_next_refresh_token_hash,
    p_next_access_token_expires_at,
    p_next_refresh_token_expires_at
  )
  returning * into v_next;

  update public.gymtrack_oauth_tokens
     set rotated_at = p_rotated_at,
         revoked_at = p_rotated_at,
         revocation_reason = 'refresh_rotated',
         replaced_by_token_id = v_next.id,
         last_used_at = p_rotated_at
   where id = v_source.id
   returning * into v_source;

  update public.gymtrack_oauth_consents
     set last_used_at = p_rotated_at
   where id = v_source.consent_id
   returning * into v_consent;

  return jsonb_build_object(
    'status',
    'rotated',
    'source_token',
    to_jsonb(v_source),
    'next_token',
    to_jsonb(v_next),
    'consent',
    to_jsonb(v_consent)
  );
end;
$$;

----------------------------------------------------------------------
-- 3) Defensive state assertion
----------------------------------------------------------------------

do $$
declare
  missing text;
begin
  -- 3a) Both functions exist with the expected signatures and are still
  --     executable only by service_role.
  select string_agg(p.proname, ', ' order by p.proname)
    into missing
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in (
     'gymtrack_consume_oauth_authorization_code',
     'gymtrack_rotate_oauth_refresh_token'
   )
   and not exists (
     select 1
       from pg_roles r
      where r.rolname = 'service_role'
        and has_function_privilege(r.oid, p.oid, 'execute')
   );

  if missing is not null then
    raise exception 'M6 regression: OAuth functions not executable by service_role: %', missing;
  end if;

  -- 3b) The rotate function copies clerk_user_id onto the rotated row.
  if not exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'gymtrack_rotate_oauth_refresh_token'
       and pg_get_functiondef(p.oid) like '%clerk_user_id%'
  ) then
    raise exception 'M6 regression: gymtrack_rotate_oauth_refresh_token does not carry clerk_user_id';
  end if;

  -- 3c) EVERY OAuth table requires clerk_user_id. The assertion names the
  --     tables that are MISSING the NOT NULL constraint, so a partially
  --     applied migration fails loudly instead of passing on the first table
  --     that happens to carry the column.
  select string_agg(expected.table_name, ', ' order by expected.table_name)
    into missing
  from (
    values
      ('gymtrack_oauth_consents'),
      ('gymtrack_oauth_authorization_codes'),
      ('gymtrack_oauth_tokens')
  ) as expected(table_name)
 where not exists (
    select 1
      from pg_class t
      join pg_namespace n on n.oid = t.relnamespace
      join pg_attribute a on a.attrelid = t.oid and a.attname = 'clerk_user_id'
     where n.nspname = 'public'
       and t.relname = expected.table_name
       and a.attnotnull
 );

  if missing is not null then
    raise exception 'M6 regression: OAuth tables do not require clerk_user_id: %', missing;
  end if;
end $$;
