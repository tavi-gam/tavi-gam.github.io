-- ============================================================================
-- CRM additions (tags, follow-ups, canned replies, WA summary, phone auto-link).
-- Idempotent. Run in Supabase SQL Editor AFTER whatsapp-bot/sql/bot_schema.sql.
-- All tables: schema shopping, RLS enabled, NO policies (RPC access only).
-- Admin RPCs: public, SECURITY DEFINER, search_path '', gated by shopping.super_ok(pass).
-- ============================================================================

-- 1. Tags ---------------------------------------------------------------------
create table if not exists shopping.family_tags(
  family text not null, tag text not null, created_at timestamptz default now(),
  primary key (family, tag));
alter table shopping.family_tags enable row level security;

create or replace function public.shop_super_tags_get(pass text)
 returns table(family text, tag text) language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query select t.family, t.tag from shopping.family_tags t order by t.family, t.tag;
end $$;

create or replace function public.shop_super_tag_set(pass text, p_family text, p_tag text, p_on boolean)
 returns void language plpgsql security definer set search_path to '' as $$
declare v text := left(btrim(coalesce(p_tag,'')), 40);
begin
  if not shopping.super_ok(pass) then return; end if;
  if v = '' or coalesce(p_family,'') = '' then return; end if;
  if p_on then
    insert into shopping.family_tags(family, tag) values (p_family, v) on conflict do nothing;
  else
    delete from shopping.family_tags where family = p_family and tag = v;
  end if;
end $$;

-- 2. Follow-ups ---------------------------------------------------------------
create table if not exists shopping.followups(
  id bigserial primary key, family text, chat_id text,
  note text not null, due date not null, done boolean not null default false,
  created_at timestamptz default now(), done_at timestamptz);
alter table shopping.followups enable row level security;

create or replace function public.shop_super_followups(pass text, p_done boolean default false)
 returns setof shopping.followups language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  if coalesce(p_done,false) then
    return query select * from (select * from shopping.followups f where f.done
      order by f.done_at desc nulls last limit 100) x order by x.done_at desc nulls last;
  else
    return query select * from shopping.followups f where not f.done order by f.due asc, f.id asc;
  end if;
end $$;

create or replace function public.shop_super_followup_add(pass text, p_family text, p_chat text, p_note text, p_due date)
 returns bigint language plpgsql security definer set search_path to '' as $$
declare v bigint;
begin
  if not shopping.super_ok(pass) then return null; end if;
  if coalesce(btrim(p_note),'') = '' or p_due is null then return null; end if;
  insert into shopping.followups(family, chat_id, note, due)
  values (nullif(p_family,''), nullif(p_chat,''), left(p_note,2000), p_due) returning id into v;
  return v;
end $$;

create or replace function public.shop_super_followup_done(pass text, p_id bigint)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  update shopping.followups set done = true, done_at = now() where id = p_id and not done;
end $$;

-- 3. Canned replies -----------------------------------------------------------
create table if not exists shopping.canned_replies(
  id bigserial primary key, title text, body text, created_at timestamptz default now());
alter table shopping.canned_replies enable row level security;

create or replace function public.shop_super_canned(pass text)
 returns table(id bigint, title text, body text) language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query select c.id, c.title, c.body from shopping.canned_replies c order by c.title, c.id;
end $$;

create or replace function public.shop_super_canned_add(pass text, p_title text, p_body text)
 returns bigint language plpgsql security definer set search_path to '' as $$
declare v bigint;
begin
  if not shopping.super_ok(pass) then return null; end if;
  if coalesce(btrim(p_title),'') = '' or coalesce(btrim(p_body),'') = '' then return null; end if;
  insert into shopping.canned_replies(title, body) values (left(btrim(p_title),120), left(p_body,4000))
  returning id into v;
  return v;
end $$;

create or replace function public.shop_super_canned_del(pass text, p_id bigint)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  delete from shopping.canned_replies where id = p_id;
end $$;

-- 4. WhatsApp summary ---------------------------------------------------------
alter table shopping.whatsapp_conversations add column if not exists summary text;
alter table shopping.whatsapp_conversations add column if not exists summary_at timestamptz;

create or replace function public.shop_super_wa_summary_set(pass text, p_chat text, p_summary text)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  update shopping.whatsapp_conversations
     set summary = left(p_summary, 500), summary_at = now()
   where chat_id = p_chat;
end $$;

-- shop_super_wa_convos returns SETOF shopping.whatsapp_conversations: new columns flow through, no recreate needed.

-- 5. Phone auto-link ----------------------------------------------------------
create table if not exists shopping.wa_link_tokens(
  token text primary key, family text not null,
  created_at timestamptz default now(), used_at timestamptz);
alter table shopping.wa_link_tokens enable row level security;

-- Family-callable (no admin pass). Family code -> hashed key via public.shop_fam(code);
-- validated against shopping.families(family). Stores the hashed key, not the raw code.
create or replace function public.shop_wa_link_token(code text)
 returns text language plpgsql security definer set search_path to '' as $$
declare f text; t text; i int;
begin
  if coalesce(code,'') = '' then return null; end if;
  f := public.shop_fam(code);
  if not exists (select 1 from shopping.families where family = f) then return null; end if;
  if (select count(*) from shopping.wa_link_tokens
        where family = f and used_at is null
          and created_at > now() - interval '1 hour') >= 5 then return null; end if;
  loop
    t := '';
    for i in 1..8 loop
      t := t || substr('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 1 + (get_byte(extensions.gen_random_bytes(1),0) % 36), 1);
    end loop;
    begin
      insert into shopping.wa_link_tokens(token, family) values (t, f);
      return t;
    exception when unique_violation then null;
    end;
  end loop;
end $$;

create or replace function public.shop_bot_link_by_token(pass text, p_token text, p_phone text)
 returns text language plpgsql security definer set search_path to '' as $$
declare f text;
begin
  if not shopping.super_ok(pass) then return null; end if;
  update shopping.wa_link_tokens set used_at = now()
   where token = upper(btrim(coalesce(p_token,''))) and used_at is null
     and created_at > now() - interval '30 minutes'
  returning family into f;
  if f is null then return null; end if;
  insert into shopping.whatsapp_contacts(phone, family) values (p_phone, f)
  on conflict (phone) do update set family = excluded.family;
  update shopping.whatsapp_conversations set family = f, updated_at = now() where chat_id = p_phone;
  return f;
end $$;

-- Grants ----------------------------------------------------------------------
grant execute on function
  public.shop_super_tags_get(text),
  public.shop_super_tag_set(text,text,text,boolean),
  public.shop_super_followups(text,boolean),
  public.shop_super_followup_add(text,text,text,text,date),
  public.shop_super_followup_done(text,bigint),
  public.shop_super_canned(text),
  public.shop_super_canned_add(text,text,text),
  public.shop_super_canned_del(text,bigint),
  public.shop_super_wa_summary_set(text,text,text),
  public.shop_super_wa_convos(text,text),
  public.shop_wa_link_token(text),
  public.shop_bot_link_by_token(text,text,text)
  to anon, authenticated;

-- Link a WhatsApp phone by the family code itself ("חיבור <code>"), with brute-force limit.
create table if not exists shopping.wa_link_fail(phone text not null, at timestamptz not null default now());
alter table shopping.wa_link_fail enable row level security;
create index if not exists wa_link_fail_phone_at on shopping.wa_link_fail(phone, at);

create or replace function public.shop_bot_link_by_code(pass text, p_code text, p_phone text)
 returns text language plpgsql security definer set search_path to '' as $$
declare f text;
begin
  if not shopping.super_ok(pass) then return null; end if;
  if (select count(*) from shopping.wa_link_fail where phone = p_phone and at > now() - interval '1 hour') >= 5 then return null; end if;
  f := public.shop_fam(btrim(coalesce(p_code,'')));
  if f is null or not exists (select 1 from shopping.families where family = f) then
    insert into shopping.wa_link_fail(phone) values (p_phone);
    delete from shopping.wa_link_fail where at < now() - interval '1 day';
    return null;
  end if;
  insert into shopping.whatsapp_contacts(phone, family) values (p_phone, f)
  on conflict (phone) do update set family = excluded.family;
  update shopping.whatsapp_conversations set family = f, updated_at = now() where chat_id = p_phone;
  return f;
end $$;
revoke all on function public.shop_bot_link_by_code(text,text,text) from public;
grant execute on function public.shop_bot_link_by_code(text,text,text) to anon, authenticated;
