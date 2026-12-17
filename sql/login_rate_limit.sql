-- ============================================================================
-- Login (family-code join) rate limiting for public.shop_join.
-- Idempotent. Run in the Supabase SQL Editor. ADDITIVE ONLY: this file does
-- NOT create, replace, or alter shop_join (its definition is not in the repo).
-- It installs an attempts table + helper functions, and documents (section 4,
-- commented out) how to wire the guard into the real shop_join definition.
--
-- Conventions matched to sql/crm.sql / sql/app_errors.sql:
--   * tables in schema shopping, RLS enabled, NO policies (RPC access only)
--   * RPCs in public, SECURITY DEFINER, search_path = ''
--   * a family code is never stored raw; only public.shop_fam(code) (the
--     hashed family key, cf. shop_wa_link_token in crm.sql) is stored.
--
-- ASSUMPTIONS (verify before wiring; each is marked TODO-VERIFY below):
--   A1. public.shop_fam(code) exists and returns a deterministic hashed key
--       for any non-empty code, existing family or not (crm.sql relies on
--       this: it hashes first, then checks shopping.families). If it returns
--       NULL for malformed codes, those attempts share one 'invalid' bucket.
--   A2. shop_join is a SECURITY DEFINER function owned by the same role that
--       owns these helpers (normally postgres in Supabase), so it can call
--       the shopping.* helpers even though anon/authenticated cannot.
--   A3. PostgREST exposes request headers via the 'request.headers' GUC
--       (standard Supabase behaviour). The client IP is taken from
--       x-forwarded-for, which Supabase's proxy sets. If the header is
--       absent, attempts fall into a shared 'unknown' IP bucket: the
--       per-code limits still apply, the per-IP limit becomes global, so
--       verify the header is present (section 5) before relying on limits.
--   A4. "Failure" means shop_join did not admit the caller to an existing
--       family (unknown code / wrong code). If shop_join auto-creates a new
--       family for an unknown code, there is no failure to record for that
--       path; then only the per-IP attempt cap (recorded on every call,
--       success included) slows enumeration. Decide which semantics
--       shop_join has before wiring (TODO-VERIFY in section 4).
--
-- *** TRANSACTION GOTCHA (read before wiring) ***
-- If shop_join RAISES an exception, the whole transaction rolls back,
-- including any attempt row inserted earlier in the same call. A
-- record-then-raise design therefore records nothing. This is why the
-- existing shop_bot_link_by_code (crm.sql) RETURNS NULL on failure instead
-- of raising: its wa_link_fail insert commits.
-- The design here follows that precedent:
--   * shopping.join_rate_guard(code) runs FIRST and only READS prior
--     committed attempts. If a limit is already exceeded it raises
--     'rate_limited' (nothing was written yet, so rollback loses nothing).
--   * shopping.join_rate_record(code, ok) is called on the outcome paths
--     that RETURN NORMALLY (success, and failure-returned-as-value).
--   * If the current shop_join raises on a bad code (e.g. invalid_argument),
--     that branch must be changed to record + return a failure value, or
--     failures will never be counted. Section 4 shows both shapes.
-- ============================================================================

-- 1. Attempts table -----------------------------------------------------------
-- One row per shop_join attempt. ip is text (x-forwarded-for first hop, may
-- be IPv4/IPv6); code_hash is shop_fam(code), never the raw code.
create table if not exists shopping.join_attempts(
  id bigserial primary key,
  at timestamptz not null default now(),
  ip text not null,
  code_hash text not null,
  ok boolean not null);
alter table shopping.join_attempts enable row level security; -- no policies: helper functions only
create index if not exists join_attempts_ip_at   on shopping.join_attempts(ip, at);
create index if not exists join_attempts_code_at on shopping.join_attempts(code_hash, at);

-- 2. Helpers (shopping schema, NOT callable by anon/authenticated) ------------
-- They are building blocks for shop_join, not client RPCs: exposing record()
-- to anon would let anyone poison another IP/code bucket or pre-fill limits.

-- Client IP from PostgREST request headers; 'unknown' when unavailable.
create or replace function shopping.join_client_ip()
 returns text language plpgsql security definer set search_path to '' as $$
declare h text;
begin
  begin
    h := (current_setting('request.headers', true)::json ->> 'x-forwarded-for');
  exception when others then h := null;
  end;
  -- first hop is the original client; cap length, never store raw header
  return coalesce(nullif(left(btrim(split_part(coalesce(h,''), ',', 1)), 64), ''), 'unknown');
end $$;

-- Hashed bucket key for an attempted code; 'invalid' for empty/malformed.
create or replace function shopping.join_code_hash(code text)
 returns text language plpgsql security definer set search_path to '' as $$
begin
  if coalesce(btrim(code),'') = '' then return 'invalid'; end if;
  return coalesce(public.shop_fam(btrim(code)), 'invalid'); -- TODO-VERIFY A1
end $$;

-- Seconds the caller must wait, 0 = allowed. Pure read, no writes.
-- Limits (sliding windows over committed attempts):
--   * 5  failures for (ip, code) in 15 min  -> guessing one code from one IP
--   * 20 failures for ip          in 15 min  -> spraying many codes
--   * 30 failures for code        in 60 min  -> distributed guessing of one
--     code. Trade-off: an attacker can lock the real family out of *joining*
--     (already-joined devices are unaffected). Keep this limit generous.
--   * 60 attempts (any outcome) for ip in 15 min -> enumeration / abuse cap
--     that also covers the auto-create semantics of A4. A household behind
--     one NAT rejoining a few devices stays far below this.
create or replace function shopping.join_retry_after(p_ip text, p_hash text)
 returns int language plpgsql security definer set search_path to '' as $$
declare wait_s int := 0; oldest timestamptz;
begin
  -- helper: if count in window >= limit, wait until oldest row leaves window
  select min(at) into oldest from shopping.join_attempts
   where ip = p_ip and code_hash = p_hash and not ok and at > now() - interval '15 minutes'
  having count(*) >= 5;
  if oldest is not null then wait_s := greatest(wait_s, ceil(extract(epoch from oldest + interval '15 minutes' - now()))::int); end if;

  select min(at) into oldest from shopping.join_attempts
   where ip = p_ip and not ok and at > now() - interval '15 minutes'
  having count(*) >= 20;
  if oldest is not null then wait_s := greatest(wait_s, ceil(extract(epoch from oldest + interval '15 minutes' - now()))::int); end if;

  select min(at) into oldest from shopping.join_attempts
   where code_hash = p_hash and not ok and at > now() - interval '60 minutes'
  having count(*) >= 30;
  if oldest is not null then wait_s := greatest(wait_s, ceil(extract(epoch from oldest + interval '60 minutes' - now()))::int); end if;

  select min(at) into oldest from shopping.join_attempts
   where ip = p_ip and at > now() - interval '15 minutes'
  having count(*) >= 60;
  if oldest is not null then wait_s := greatest(wait_s, ceil(extract(epoch from oldest + interval '15 minutes' - now()))::int); end if;

  return wait_s;
end $$;

-- Guard: call at the very top of shop_join, before any lookup/write.
-- Raises the client-detectable error (contract in section 3); returns void
-- when the attempt may proceed.
create or replace function shopping.join_rate_guard(code text)
 returns void language plpgsql security definer set search_path to '' as $$
declare w int;
begin
  w := shopping.join_retry_after(shopping.join_client_ip(), shopping.join_code_hash(code));
  if w > 0 then
    raise exception 'rate_limited' using
      errcode = 'P0001',
      detail  = 'retry_after_seconds=' || w,
      hint    = 'Too many join attempts. Wait and try again.';
  end if;
end $$;

-- Record the outcome. Call ONLY on paths that return normally (see gotcha).
-- A success also clears that (ip, code) failure history, so a family member
-- who mistyped a few times is not punished after getting in.
create or replace function shopping.join_rate_record(code text, p_ok boolean)
 returns void language plpgsql security definer set search_path to '' as $$
declare v_ip text := shopping.join_client_ip(); v_hash text := shopping.join_code_hash(code);
begin
  insert into shopping.join_attempts(ip, code_hash, ok) values (v_ip, v_hash, coalesce(p_ok,false));
  if p_ok then
    delete from shopping.join_attempts
     where ip = v_ip and code_hash = v_hash and not ok;
  end if;
  -- opportunistic retention (cf. wa_link_fail cleanup in crm.sql); windows
  -- above need at most 60 minutes, 7 days leaves room to inspect abuse.
  delete from shopping.join_attempts where at < now() - interval '7 days';
end $$;

revoke all on function shopping.join_client_ip(),
  shopping.join_code_hash(text),
  shopping.join_retry_after(text,text),
  shopping.join_rate_guard(text),
  shopping.join_rate_record(text,boolean)
  from public, anon, authenticated;

-- 3. Client error contract ----------------------------------------------------
-- When limited, the RPC fails and PostgREST returns an error object:
--   { "code": "P0001",
--     "message": "rate_limited",
--     "details": "retry_after_seconds=<int>",
--     "hint": "Too many join attempts. Wait and try again." }
-- Client detection: e.message === 'rate_limited' (do not rely on e.code
-- alone; P0001 is the generic raise_exception SQLSTATE). Parse the integer
-- after 'retry_after_seconds=' in e.details for a "try again in N minutes"
-- message; if parsing fails, show a generic wait message. The client must
-- NOT auto-retry in a loop: one retry after the stated delay at most.
-- NOTE: no client change is included here; until the client handles
-- 'rate_limited' it will surface as a generic join failure, which is safe
-- but unhelpful. Ship the client handling together with the wiring.

-- 4. OPTIONAL wiring snippet (DO NOT RUN AS-IS) -------------------------------
-- shop_join's real definition is not in the repo, so this file deliberately
-- does not replace it. To wire the guard:
--   1. In the Supabase SQL Editor, fetch the current definition first and
--      save it (this is also your rollback):
--        select pg_get_functiondef(oid) from pg_proc
--         where proname = 'shop_join' and pronamespace = 'public'::regnamespace;
--   2. Edit that definition in place (create or replace with the SAME
--      signature/return type), adding exactly two kinds of lines:
--
--      begin
--        perform shopping.join_rate_guard(code);        -- (a) first line
--        ... existing lookup ...
--        if <code not admitted> then
--          perform shopping.join_rate_record(code, false);  -- (b) failure
--          return <existing failure value>;  -- must RETURN, not raise,
--        end if;                             --     or (b) rolls back
--        ... existing success path ...
--        perform shopping.join_rate_record(code, true);     -- (c) success
--        return <existing success value>;
--      end
--
--      TODO-VERIFY against the real definition:
--        - parameter name for the code (shown as `code` above; the client
--          sends {code, ref?}, so it is probably `code` plus optional `ref`)
--        - failure shape: if it currently raises (e.g. invalid_argument),
--          convert that branch to record + return the failure value the
--          client already handles, OR keep the raise and accept that only
--          the guard (reading prior committed rows) works while failures
--          go unrecorded -- i.e. limits would never trip. The return shape
--          is required for this design to function.
--        - auto-create semantics (A4): if an unknown code creates a family,
--          record that path as ok=true; the per-IP attempt cap still applies.
--        - ref/referral handling must stay untouched.
--   3. Re-run the edited definition once. Keep the saved original from
--      step 1 outside the repo (it may contain logic not in git).
--
-- 5. Apply order / verification / rollback ------------------------------------
-- Apply order:
--   1. This file (table + helpers). Safe on its own: nothing calls them yet,
--      so behaviour does not change.
--   2. Client handling for 'rate_limited' (separate change, not in this file).
--   3. The section-4 wiring edit to shop_join.
-- Verify after step 1 (SQL Editor, as postgres):
--   select shopping.join_retry_after('203.0.113.1', 'invalid');  -- expect 0
--   -- header check (A3): call shop_join from the app once after wiring and
--   -- confirm join_attempts.ip is a real address, not 'unknown'.
-- Verify after step 3 with a THROWAWAY test code (never a real family code):
--   6 failed joins with the same wrong code from one network; the 6th+
--   should return the rate_limited error with retry_after_seconds > 0, and
--   a correct join from a different network should still succeed.
-- Rollback:
--   * Wiring: re-run the saved original shop_join definition (step 4.1).
--     The helpers/table can stay; unused, they are inert.
--   * Full removal (optional, destructive to attempt history only):
--       drop function if exists shopping.join_rate_guard(text),
--         shopping.join_rate_record(text,boolean),
--         shopping.join_retry_after(text,text),
--         shopping.join_code_hash(text), shopping.join_client_ip();
--       drop table if exists shopping.join_attempts;
