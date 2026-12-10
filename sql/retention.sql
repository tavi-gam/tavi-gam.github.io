-- Data retention (matches privacy.html): errors 90 days, WhatsApp messages 12 months. Runs daily via pg_cron.
create or replace function shopping.retention_cleanup() returns void language sql security definer set search_path to '' as $$
  delete from public.app_errors where created_at < now() - interval '90 days';
  delete from shopping.whatsapp_messages where at < now() - interval '12 months';
$$;
revoke all on function shopping.retention_cleanup() from public, anon, authenticated;
select cron.schedule('retention_cleanup','17 3 * * *','select shopping.retention_cleanup()');
