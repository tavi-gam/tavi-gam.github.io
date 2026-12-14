-- Human hand-off: outbound queue for the WhatsApp-Web relay + "end conversation".
create table if not exists shopping.wa_outbox(
  id bigserial primary key, chat text not null, body text not null,
  created_at timestamptz not null default now(), sent_at timestamptz);
alter table shopping.wa_outbox enable row level security;
create index if not exists wa_outbox_pending on shopping.wa_outbox(id) where sent_at is null;

-- admin sends a manual message (queued; relay delivers it). body '__END__' = end-of-conversation marker.
create or replace function public.shop_super_wa_queue(pass text, p_chat text, p_body text)
 returns boolean language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return false; end if;
  if coalesce(btrim(p_body),'') = '' or coalesce(p_chat,'') = '' then return false; end if;
  insert into shopping.wa_outbox(chat, body) values (p_chat, left(p_body, 4000));
  if p_body <> '__END__' then
    insert into shopping.whatsapp_messages(event_id, chat_id, direction, body)
    values ('out:'||gen_random_uuid(), p_chat, 'out', left(p_body, 4000));
  end if;
  update shopping.whatsapp_conversations set updated_at = now() where chat_id = p_chat;
  return true;
end $$;

-- admin ends the human conversation: bot takes over again and greets with the menu.
create or replace function public.shop_super_wa_end(pass text, p_chat text)
 returns boolean language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return false; end if;
  update shopping.whatsapp_conversations
     set mode = 'AUTO', current_menu = 'root', collected = '{}'::jsonb, updated_at = now()
   where chat_id = p_chat;
  insert into shopping.wa_outbox(chat, body) values (p_chat, '__END__');
  insert into shopping.admin_audit(action, detail) values ('wa_end', jsonb_build_object('chat', p_chat));
  return true;
end $$;

-- relay takes pending outbound messages (marks them sent).
create or replace function public.shop_bot_outbox_take(pass text)
 returns table(id bigint, chat text, body text) language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query
    update shopping.wa_outbox o set sent_at = now()
     where o.id in (select x.id from shopping.wa_outbox x where x.sent_at is null order by x.id limit 20)
    returning o.id, o.chat, o.body;
end $$;

revoke all on function public.shop_super_wa_queue(text,text,text), public.shop_super_wa_end(text,text), public.shop_bot_outbox_take(text) from public;
grant execute on function public.shop_super_wa_queue(text,text,text), public.shop_super_wa_end(text,text), public.shop_bot_outbox_take(text) to anon, authenticated;

-- Who is in each conversation (name, readable family code, last message) for the admin page.
create or replace function public.shop_super_wa_people(pass text)
 returns table(chat_id text, name text, family_code text, last_in text, last_at timestamptz)
 language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query
  select c.chat_id, ct.name, f.code,
         (select m.body from shopping.whatsapp_messages m where m.chat_id = c.chat_id and m.direction = 'in' order by m.at desc limit 1),
         (select max(m.at) from shopping.whatsapp_messages m where m.chat_id = c.chat_id)
    from shopping.whatsapp_conversations c
    left join shopping.whatsapp_contacts ct on ct.phone = c.chat_id
    left join shopping.families f on f.family = coalesce(c.family, ct.family);
end $$;

create or replace function public.shop_bot_contact_name(pass text, p_phone text, p_name text)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  if coalesce(btrim(p_name),'') = '' then return; end if;
  insert into shopping.whatsapp_contacts(phone, name) values (p_phone, left(p_name, 80))
  on conflict (phone) do update set name = excluded.name;
end $$;
revoke all on function public.shop_super_wa_people(text), public.shop_bot_contact_name(text,text,text) from public;
grant execute on function public.shop_super_wa_people(text), public.shop_bot_contact_name(text,text,text) to anon, authenticated;
