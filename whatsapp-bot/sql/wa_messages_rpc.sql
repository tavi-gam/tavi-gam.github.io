-- Admin RPC: last N messages of a chat (oldest first). Used by edge function wa-summary.
create or replace function public.shop_super_wa_messages(pass text, p_chat text, p_limit int default 30)
 returns table(direction text, body text, at timestamptz) language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query select m.direction, m.body, m.at from (
    select * from shopping.whatsapp_messages where chat_id = p_chat order by at desc limit greatest(1, least(coalesce(p_limit,30), 100))
  ) m order by m.at asc;
end $$;
grant execute on function public.shop_super_wa_messages(text,text,int) to anon, authenticated;
