-- ============================================================================
-- Family-code rotation — ADMIN-ASSISTED ONLY (decision 2026-12-17).
--
-- Purpose: when a family code leaks, the admin (and only the admin, from the
-- control center) rotates it: a fresh 6-digit code is generated server-side,
-- every family-keyed row is re-keyed from shop_fam(old) to shop_fam(new) in
-- ONE transaction, and the old code stops working. There is deliberately NO
-- self-service rotation: anyone holding the leaked code could otherwise
-- rotate it and lock the family out (leak -> takeover). The app's
-- "החלפת קוד משפחתי" button only opens a support request.
--
-- Auth model: public.shop_super_rotate_code(pass, p_family[, p_old_code])
-- gated by shopping.super_ok(pass), same as every shop_super_* RPC.
-- p_family is the HASHED family key (shopping.families.family, i.e. the
-- control center's fid) — tables store shop_fam(code), never the raw code.
-- p_old_code is optional: when the control center knows the raw old code it
-- passes it so columns that store the RAW code (named code, in tables that
-- also carry a family column) can be scrubbed to the new code too.
--
-- How to apply: run this whole file once in the Supabase SQL Editor. It is
-- idempotent (create-or-replace / if-not-exists) and additive: it creates
-- shopping.rotated_codes and the RPC, and changes no existing data.
--
-- REQUIRED FOLLOW-UP (read before first real rotation):
--   If shop_join auto-creates a family for an unknown code, the tombstone
--   table alone does NOT stop the old code from being recreated as a new
--   EMPTY family the next time a member's device (still holding the old
--   code) reconnects. Members would land in an empty list and might start
--   writing there. shop_join must check shopping.rotated_codes BEFORE any
--   auto-create path — see the commented snippet at the bottom of this file.
--   Verify shop_join's behavior first (pre-flight query 2) and wire the
--   check in the same maintenance window as the first rotation.
--
-- Rollback: drop function public.shop_super_rotate_code(text,text,text);
-- (and, only if no rotation was ever performed, drop table
-- shopping.rotated_codes). A completed rotation is NOT undone by rollback —
-- data is already re-keyed; rotating again issues another fresh code.
-- ============================================================================

-- Pre-flight discovery (read-only; run BEFORE applying, save the output) ----
-- 1. Every column this migration's dynamic re-key would touch:
--   select table_name, column_name, data_type
--     from information_schema.columns
--    where table_schema = 'shopping'
--      and column_name in ('family','family_code','code')
--    order by 1,2;
-- 2. Core RPC definitions (rollback source + verify shop_join auto-create):
--   select proname, pg_get_functiondef(oid) from pg_proc
--    where pronamespace = 'public'::regnamespace
--      and proname in ('shop_join','shop_fam','shop_get','shop_put','shop_del');
-- 3. Foreign keys into shopping.families (check ON UPDATE behavior; this
--    migration defers constraints, but non-deferrable FKs without CASCADE
--    will make rotation fail safe with a full rollback):
--   select conname, conrelid::regclass, confrelid::regclass,
--          pg_get_constraintdef(oid)
--     from pg_constraint where contype = 'f'
--      and confrelid = 'shopping.families'::regclass;
-- 4. Confirm the audit table exists (rotation logs there when present):
--   select to_regclass('shopping.admin_audit');

-- Tombstone / rotation record. Stores HASHED keys only, never raw codes:
-- a raw-code table would itself become a leak of every rotated code.
create table if not exists shopping.rotated_codes(
  old_code_hash text primary key,
  new_code_hash text not null,
  rotated_at timestamptz not null default now());
alter table shopping.rotated_codes enable row level security;
-- RLS enabled, NO policies: RPC access only (house pattern).

create or replace function public.shop_super_rotate_code(
  pass text, p_family text, p_old_code text default null)
 returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  old_f text := btrim(coalesce(p_family,''));
  old_code text := nullif(btrim(coalesce(p_old_code,'')),'');
  new_code text; new_f text; tries int := 0;
  rec record; n bigint; total bigint := 0; tables text[] := '{}';
begin
  if not shopping.super_ok(pass) then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;
  if old_f = '' then
    return jsonb_build_object('ok', false, 'error', 'invalid_argument');
  end if;

  -- Serialize rotations of the same family; also lock the families row so a
  -- concurrent rotation/delete of this family cannot interleave.
  perform pg_advisory_xact_lock(hashtext('shop_rotate:' || old_f));
  perform 1 from shopping.families where family = old_f for update;
  if not found then
    if exists (select 1 from shopping.rotated_codes where old_code_hash = old_f) then
      return jsonb_build_object('ok', false, 'error', 'already_rotated');
    end if;
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  -- If the caller supplied the raw old code, it must match the family key;
  -- otherwise raw-code scrubbing below could touch another family's rows.
  if old_code is not null and public.shop_fam(old_code) is distinct from old_f then
    return jsonb_build_object('ok', false, 'error', 'code_mismatch');
  end if;

  -- Fresh 6-digit code, same format the app generates (index.html gen()).
  loop
    tries := tries + 1;
    if tries > 50 then
      return jsonb_build_object('ok', false, 'error', 'code_taken');
    end if;
    new_code := '';
    for i in 1..6 loop
      new_code := new_code ||
        (get_byte(extensions.gen_random_bytes(1), 0) % 10)::text;
    end loop;
    new_f := public.shop_fam(new_code);
    exit when new_f is not null
      and new_code is distinct from old_code
      and not exists (select 1 from shopping.families where family = new_f)
      and not exists (select 1 from shopping.rotated_codes
                       where old_code_hash = new_f or new_code_hash = new_f);
  end loop;

  -- Let deferrable FKs be checked at commit, after every table is re-keyed.
  execute 'set constraints all deferred';

  -- Pending WhatsApp link tokens die with the old code (never re-keyed):
  -- an old token must not link a phone to the family after rotation.
  if to_regclass('shopping.wa_link_tokens') is not null then
    delete from shopping.wa_link_tokens where family = old_f;
    get diagnostics n = row_count;
    if n > 0 then
      total := total + n; tables := tables || 'wa_link_tokens(deleted)';
    end if;
  end if;

  -- Re-key every base table in shopping with a family-key column.
  -- Heuristic, deliberately narrow:
  --   * columns named family / family_code hold the hashed key
  --     (shop_fam(code)) -> set to the new hashed key where = old key;
  --   * columns named code hold the RAW code -> set to the new raw code
  --     where = old raw code, ONLY in tables that also have a family /
  --     family_code column (an unrelated product/barcode "code" column in
  --     some other table must never be rewritten by a 6-digit coincidence),
  --     and only when the caller supplied p_old_code;
  --   * exclusions: rotated_codes itself (the tombstone), wa_link_tokens
  --     (deleted above), views (BASE TABLE only), non-text columns.
  -- public.app_errors(family) is intentionally not touched: it is NULL by
  -- design and lives outside the shopping schema.
  -- Any failure (PK/unique/FK) aborts the whole transaction: no partial
  -- rotation is possible.
  for rec in
    select c.table_name, c.column_name
      from information_schema.columns c
      join information_schema.tables t
        on t.table_schema = c.table_schema and t.table_name = c.table_name
       and t.table_type = 'BASE TABLE'
     where c.table_schema = 'shopping'
       and c.column_name in ('family','family_code','code')
       and c.data_type in ('text','character varying','character')
       and c.table_name not in ('rotated_codes','wa_link_tokens')
       and (c.column_name <> 'code' or exists (
              select 1 from information_schema.columns c2
               where c2.table_schema = 'shopping'
                 and c2.table_name = c.table_name
                 and c2.column_name in ('family','family_code')))
     order by (c.table_name = 'families') desc, c.table_name, c.column_name
  loop
    if rec.column_name = 'code' then
      continue when old_code is null;
      execute format('update shopping.%I set %I = $1 where %I = $2',
                     rec.table_name, rec.column_name, rec.column_name)
        using new_code, old_code;
    else
      execute format('update shopping.%I set %I = $1 where %I = $2',
                     rec.table_name, rec.column_name, rec.column_name)
        using new_f, old_f;
    end if;
    get diagnostics n = row_count;
    if n > 0 then
      total := total + n;
      tables := tables || (rec.table_name || '.' || rec.column_name);
    end if;
  end loop;

  insert into shopping.rotated_codes(old_code_hash, new_code_hash)
  values (old_f, new_f)
  on conflict (old_code_hash) do update
    set new_code_hash = excluded.new_code_hash, rotated_at = now();

  -- Audit (house pattern: shopping.admin_audit). Hashes only, never raw
  -- codes. Guarded so the migration works even if the table is absent;
  -- rotated_codes above is then the sole record.
  if to_regclass('shopping.admin_audit') is not null then
    execute 'insert into shopping.admin_audit(action, detail) values ($1, $2)'
      using 'code_rotate', jsonb_build_object(
        'old_family', old_f, 'new_family', new_f,
        'tables', to_jsonb(tables), 'rows', total);
  end if;

  return jsonb_build_object(
    'ok', true,
    'old_code', old_code,
    'new_code', new_code,
    'tables_updated', to_jsonb(tables),
    'rows_updated', total);
end $$;

revoke all on function public.shop_super_rotate_code(text,text,text) from public;
grant execute on function public.shop_super_rotate_code(text,text,text)
  to anon, authenticated;

-- ============================================================================
-- REQUIRED shop_join tombstone check (commented: shop_join's definition is
-- not in this repo, so this cannot be applied blindly). Inside shop_join,
-- BEFORE any auto-create of an unknown family, add the equivalent of:
--
--   if exists (select 1 from shopping.rotated_codes
--               where old_code_hash = public.shop_fam(btrim(code))) then
--     return null;  -- or raise 'invalid_argument', matching shop_join's
--                   -- existing unknown-code behavior exactly, so a rotated
--                   -- code is indistinguishable from a wrong code.
--   end if;
--
-- Without this, if shop_join auto-creates unknown codes, the old code
-- resurrects as an empty family on the next member reconnect.
-- ============================================================================
