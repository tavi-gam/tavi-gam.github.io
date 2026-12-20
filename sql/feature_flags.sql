-- ============================================================================
-- Feature flags (remote switches from the admin center, no app release needed).
-- Idempotent. Run in Supabase SQL Editor.
-- Table: schema shopping, RLS enabled, NO policies (RPC access only).
-- Admin RPCs gated by shopping.super_ok(pass), like the other shop_super_* RPCs.
-- Public read RPC shop_flags() lets the app fetch the flags at startup.
--
-- Flags:
--   maintenance_on    boolean  show a maintenance banner to all families
--   maintenance_text  text     banner text (<= 200 chars)
--   trial_days        int      trial length for NEW families (1..90)
--   demo_locks        boolean  advanced features locked in demo mode
--
-- NOTE: running this SQL only stores/serves the flags. The app (index.html)
-- must also read shop_flags() at startup and apply them (banner, demo locks),
-- and family creation must use trial_days, before the switches affect users.
-- ============================================================================

create table if not exists shopping.feature_flags(
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now());
alter table shopping.feature_flags enable row level security;

insert into shopping.feature_flags(key, value) values
  ('maintenance_on',   'false'::jsonb),
  ('maintenance_text', '""'::jsonb),
  ('trial_days',       '14'::jsonb),
  ('demo_locks',       'true'::jsonb)
on conflict (key) do nothing;

-- Admin: read all flags as one JSON object.
create or replace function public.shop_super_flags_get(pass text)
 returns jsonb language plpgsql security definer set search_path to '' as $$
declare v jsonb;
begin
  if not shopping.super_ok(pass) then return null; end if;
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v
    from shopping.feature_flags;
  return v;
end $$;

-- Admin: update flags. Only allowlisted keys, with type/range validation.
create or replace function public.shop_super_flags_set(pass text, p_flags jsonb)
 returns jsonb language plpgsql security definer set search_path to '' as $$
declare
  v_trial int;
begin
  if not shopping.super_ok(pass) then return null; end if;
  if p_flags is null or jsonb_typeof(p_flags) <> 'object' then return null; end if;

  if p_flags ? 'maintenance_on' then
    insert into shopping.feature_flags(key, value)
    values ('maintenance_on', to_jsonb(coalesce((p_flags->>'maintenance_on')::boolean, false)))
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;

  if p_flags ? 'maintenance_text' then
    insert into shopping.feature_flags(key, value)
    values ('maintenance_text', to_jsonb(left(coalesce(p_flags->>'maintenance_text', ''), 200)))
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;

  if p_flags ? 'trial_days' then
    v_trial := least(90, greatest(1, coalesce((p_flags->>'trial_days')::int, 14)));
    insert into shopping.feature_flags(key, value)
    values ('trial_days', to_jsonb(v_trial))
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;

  if p_flags ? 'demo_locks' then
    insert into shopping.feature_flags(key, value)
    values ('demo_locks', to_jsonb(coalesce((p_flags->>'demo_locks')::boolean, true)))
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;

  return public.shop_super_flags_get(pass);
end $$;

-- Public: the app reads flags at startup (no admin pass). Read-only, no secrets.
create or replace function public.shop_flags()
 returns jsonb language plpgsql security definer set search_path to '' as $$
declare v jsonb;
begin
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v
    from shopping.feature_flags
   where key in ('maintenance_on', 'maintenance_text', 'trial_days', 'demo_locks');
  return v;
end $$;

grant execute on function
  public.shop_super_flags_get(text),
  public.shop_super_flags_set(text, jsonb),
  public.shop_flags()
  to anon, authenticated;
