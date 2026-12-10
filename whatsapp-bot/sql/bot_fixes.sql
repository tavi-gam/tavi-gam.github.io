-- Bot fixes. Run manually in Supabase SQL Editor (after bot_schema.sql).

-- 3) bad pass raises instead of returning false (false = "duplicate")
create or replace function public.shop_bot_msg_new(pass text, p_event_id text, p_chat text, p_dir text, p_body text)
 returns boolean language plpgsql security definer set search_path to '' as $$
declare ins int;
begin
  if not shopping.super_ok(pass) then raise exception 'shop_bot_msg_new: bad admin pass' using errcode = '28000'; end if;
  insert into shopping.whatsapp_messages(event_id, chat_id, direction, body)
  values (p_event_id, p_chat, p_dir, left(coalesce(p_body,''),4000))
  on conflict (event_id) do nothing;
  get diagnostics ins = row_count;
  return ins > 0;
end $$;

-- 2) un-mark an inbound message so Meta's retry is processed (called when reply send fails)
create or replace function public.shop_bot_msg_unmark(pass text, p_event_id text)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then raise exception 'shop_bot_msg_unmark: bad admin pass' using errcode = '28000'; end if;
  delete from shopping.whatsapp_messages where event_id = p_event_id and direction = 'in';
end $$;
grant execute on function public.shop_bot_msg_unmark(text,text) to anon, authenticated;

-- 4) never overwrite an existing MANUAL/PAUSED mode with AUTO (admin takeover race)
create or replace function public.shop_bot_convo_save(pass text, p_chat text, p_family text, p_mode text, p_current text, p_prev text, p_collected jsonb)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  insert into shopping.whatsapp_conversations(chat_id, family, mode, current_menu, previous_menu, collected, updated_at)
  values (p_chat, p_family, coalesce(p_mode,'AUTO'), coalesce(p_current,'root'), p_prev, coalesce(p_collected,'{}'::jsonb), now())
  on conflict (chat_id) do update set
    family=coalesce(excluded.family, shopping.whatsapp_conversations.family),
    mode=case when shopping.whatsapp_conversations.mode<>'AUTO' and excluded.mode='AUTO'
              then shopping.whatsapp_conversations.mode else excluded.mode end,
    current_menu=excluded.current_menu,
    previous_menu=excluded.previous_menu, collected=excluded.collected, updated_at=now();
end $$;

-- 5) normalize chat ids: strip '@c.us' (webhook uses digits only)
-- whatsapp_conversations.chat_id is PRIMARY KEY: merge conflicts first.
do $$
begin
  -- if a digits row exists, carry over a non-AUTO mode from the @c.us row, then drop the duplicate
  update shopping.whatsapp_conversations d
     set mode = o.mode, updated_at = now()
    from shopping.whatsapp_conversations o
   where o.chat_id = d.chat_id || '@c.us' and o.chat_id like '%@c.us'
     and o.mode <> 'AUTO' and d.mode = 'AUTO';
  delete from shopping.whatsapp_conversations o
   where o.chat_id like '%@c.us'
     and exists (select 1 from shopping.whatsapp_conversations d where d.chat_id = replace(o.chat_id,'@c.us',''));
  update shopping.whatsapp_conversations set chat_id = replace(chat_id,'@c.us','') where chat_id like '%@c.us';
  -- messages: no unique constraint on chat_id, plain update
  update shopping.whatsapp_messages set chat_id = replace(chat_id,'@c.us','') where chat_id like '%@c.us';
end $$;
