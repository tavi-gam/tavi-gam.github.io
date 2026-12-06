-- ============================================================================
-- WhatsApp bot backend — ADDITIVE ONLY. Run in Supabase SQL Editor.
-- All tables: RLS enabled, NO policies (access only via SECURITY DEFINER RPCs).
-- All RPCs: public schema, SECURITY DEFINER, search_path='', gated by super_ok.
-- The bot server calls them with the admin pass (server secret). No DELETEs.
-- ============================================================================

create table if not exists shopping.whatsapp_contacts(
  id uuid primary key default gen_random_uuid(),
  phone text unique not null, family text, name text,
  created_at timestamptz default now());
create table if not exists shopping.whatsapp_conversations(
  chat_id text primary key, family text,
  mode text not null default 'AUTO' check (mode in ('AUTO','MANUAL','PAUSED')),
  current_menu text default 'root', previous_menu text,
  collected jsonb not null default '{}'::jsonb,
  updated_at timestamptz default now());
create table if not exists shopping.whatsapp_messages(
  id uuid primary key default gen_random_uuid(),
  event_id text unique not null, chat_id text, direction text, body text,
  at timestamptz default now());
create index if not exists wa_msg_chat on shopping.whatsapp_messages(chat_id, at desc);
create table if not exists shopping.bot_metrics(name text primary key, n bigint not null default 0);

alter table shopping.whatsapp_contacts      enable row level security;
alter table shopping.whatsapp_conversations enable row level security;
alter table shopping.whatsapp_messages      enable row level security;
alter table shopping.bot_metrics            enable row level security;

-- dedup: insert the inbound message; returns true only if it was NEW
create or replace function public.shop_bot_msg_new(pass text, p_event_id text, p_chat text, p_dir text, p_body text)
 returns boolean language plpgsql security definer set search_path to '' as $$
declare ins int;
begin
  if not shopping.super_ok(pass) then return false; end if;
  insert into shopping.whatsapp_messages(event_id, chat_id, direction, body)
  values (p_event_id, p_chat, p_dir, left(coalesce(p_body,''),4000))
  on conflict (event_id) do nothing;
  get diagnostics ins = row_count;
  return ins > 0;
end $$;

create or replace function public.shop_bot_metric(pass text, p_name text)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  insert into shopping.bot_metrics(name, n) values (p_name, 1)
  on conflict (name) do update set n = shopping.bot_metrics.n + 1;
end $$;

create or replace function public.shop_super_audit_add(pass text, p_action text, p_detail jsonb)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  insert into shopping.admin_audit(action, detail) values (p_action, p_detail);
end $$;

create or replace function public.shop_bot_convo_get(pass text, p_chat text)
 returns setof shopping.whatsapp_conversations language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query select * from shopping.whatsapp_conversations where chat_id = p_chat;
end $$;

create or replace function public.shop_bot_convo_save(pass text, p_chat text, p_family text, p_mode text, p_current text, p_prev text, p_collected jsonb)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  insert into shopping.whatsapp_conversations(chat_id, family, mode, current_menu, previous_menu, collected, updated_at)
  values (p_chat, p_family, coalesce(p_mode,'AUTO'), coalesce(p_current,'root'), p_prev, coalesce(p_collected,'{}'::jsonb), now())
  on conflict (chat_id) do update set
    family=coalesce(excluded.family, shopping.whatsapp_conversations.family),
    mode=excluded.mode, current_menu=excluded.current_menu,
    previous_menu=excluded.previous_menu, collected=excluded.collected, updated_at=now();
end $$;

-- CRM reads conversations / flips mode (takeover + return-to-bot)
create or replace function public.shop_super_wa_convos(pass text, p_mode text)
 returns setof shopping.whatsapp_conversations language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query select * from shopping.whatsapp_conversations
    where p_mode is null or mode = p_mode order by updated_at desc;
end $$;

create or replace function public.shop_super_wa_setmode(pass text, p_chat text, p_mode text)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  if p_mode not in ('AUTO','MANUAL','PAUSED') then return; end if;
  update shopping.whatsapp_conversations set mode=p_mode, updated_at=now() where chat_id=p_chat;
  insert into shopping.admin_audit(action, detail) values ('wa_setmode', jsonb_build_object('chat',p_chat,'mode',p_mode));
end $$;

-- phone <-> family link
create or replace function public.shop_bot_contact_resolve(pass text, p_phone text)
 returns text language plpgsql security definer set search_path to '' as $$
declare f text;
begin
  if not shopping.super_ok(pass) then return null; end if;
  select family into f from shopping.whatsapp_contacts where phone = p_phone;
  return f;
end $$;

create or replace function public.shop_bot_contact_link(pass text, p_phone text, p_family text, p_name text)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  insert into shopping.whatsapp_contacts(phone, family, name) values (p_phone, p_family, p_name)
  on conflict (phone) do update set family=coalesce(excluded.family, shopping.whatsapp_contacts.family),
    name=coalesce(excluded.name, shopping.whatsapp_contacts.name);
end $$;

grant execute on function
  public.shop_bot_msg_new(text,text,text,text,text),
  public.shop_bot_metric(text,text),
  public.shop_super_audit_add(text,text,jsonb),
  public.shop_bot_convo_get(text,text),
  public.shop_bot_convo_save(text,text,text,text,text,text,jsonb),
  public.shop_super_wa_convos(text,text),
  public.shop_super_wa_setmode(text,text,text),
  public.shop_bot_contact_resolve(text,text),
  public.shop_bot_contact_link(text,text,text,text)
  to anon, authenticated;
