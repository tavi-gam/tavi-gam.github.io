-- App error logging. Run in Supabase SQL editor.
-- Admin password check: shopping.super_ok(pass) (same as whatsapp-bot/sql/bot_schema.sql).
create table if not exists public.app_errors(
  id bigserial primary key,
  created_at timestamptz not null default now(),
  family text null, msg text, src text, line int, ua text, url text,
  count int not null default 1
);
create index if not exists app_errors_created_idx on public.app_errors(created_at desc);
alter table public.app_errors enable row level security; -- no policies: access only via functions

create or replace function public.log_app_error(p_family text,p_msg text,p_src text,p_line int,p_ua text,p_url text)
 returns void language plpgsql security definer set search_path to '' as $$
declare m text:=left(coalesce(p_msg,''),500); s text:=left(p_src,300); n int;
begin
  if (select count(*) from public.app_errors where created_at>now()-interval '1 day')>=5000 then return; end if;
  update public.app_errors set count=count+1
   where id=(select id from public.app_errors
             where msg=m and src is not distinct from s and line is not distinct from p_line
               and created_at>now()-interval '1 hour' order by id desc limit 1);
  get diagnostics n = row_count;
  if n>0 then return; end if;
  insert into public.app_errors(family,msg,src,line,ua,url)
  values (null,m,s,p_line,left(p_ua,300),left(split_part(split_part(p_url,'#',1),'?',1),300)); -- never store family codes or query/hash
end $$;

create or replace function public.shop_super_errors(pass text, p_days int default 7)
 returns table(id bigint, created_at timestamptz, family text, msg text, src text, line int, ua text, url text, count int)
 language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  return query select e.id,e.created_at,e.family,e.msg,e.src,e.line,e.ua,e.url,e.count
    from public.app_errors e where e.created_at>now()-make_interval(days=>greatest(coalesce(p_days,7),1))
    order by e.created_at desc limit 300;
end $$;

create or replace function public.shop_super_errors_clear(pass text)
 returns void language plpgsql security definer set search_path to '' as $$
begin
  if not shopping.super_ok(pass) then return; end if;
  delete from public.app_errors where true;
end $$;

grant execute on function public.log_app_error(text,text,text,int,text,text),
  public.shop_super_errors(text,int), public.shop_super_errors_clear(text) to anon, authenticated;
