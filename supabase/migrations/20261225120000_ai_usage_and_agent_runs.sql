-- AI spend guard and command bar run records
--
-- Two service-role-only tables and the functions that write them.
--
--   ai_usage     One row per user per UTC day: how many AI requests they have made.
--                fb_ai_consume adds one only while the count is under the limit, in a
--                single statement, so two requests at once cannot both take the last one.
--
--   agent_runs   One row per command bar submission, keyed by the id the browser sends
--                (the Idempotency-Key header). It holds the run's journal (each change,
--                written before it is made, with the fields it replaces) and the reply
--                that was sent. A retry with the same id gets that reply instead of a
--                second run, and Undo reads the journal.
--
-- Design notes:
--   - The tables are the protection. RLS is enabled with NO policies and every right on
--     them is revoked from anon and authenticated. Browsers go through the API, which
--     uses service_role.
--   - The functions are SECURITY INVOKER (the default), so they run with the caller's own
--     rights: anon and authenticated may call them, but the first table they touch refuses
--     with "permission denied". Never make one SECURITY DEFINER. The one answer that
--     touches no table is fb_ai_consume with a limit of null, 0 or less: a fixed (false, 0).
--   - EXECUTE is deliberately NOT revoked from anon and authenticated. On Supabase images
--     where supautils.hint_roles is set (seen on postgres 17.6.1.106), a call by one of
--     those roles to a function it may not execute crashes the backend, and Postgres then
--     restarts every connection. Anyone with the public anon key could do that at will.
--   - Every write to a run is conditional on the run's status, inside one statement or
--     under a row lock, so two server instances cannot both own a run.
--   - Journals can hold card text (the notes a change replaced). Rows are deleted when
--     their user is deleted, and a user's rows older than the retention period are
--     removed the next time that user starts a run (not while the row's undo is in progress).
--   - The API works without this migration: it counts and records in memory, per server
--     instance, and logs that it is doing so. Apply this to make both durable.
--
-- NOT APPLIED by CI: applied manually, per the migration policy in HANDOFF.md.

-- ── ai_usage ──────────────────────────────────────────────────────────────────

create table if not exists public.ai_usage (
  user_id    uuid        not null references auth.users(id) on delete cascade,
  day        date        not null,
  calls      integer     not null default 0 check (calls >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, day)
);

alter table public.ai_usage enable row level security;
revoke all on public.ai_usage from anon, authenticated;
-- Named because Supabase stopped granting new tables to service_role by default (changelog
-- 45329, existing projects from 30 October 2026). The functions run with its rights.
grant select, insert, update, delete on public.ai_usage to service_role;

-- Count one AI request for p_user today (UTC), unless that would pass p_limit.
-- Returns whether the request may go ahead and the count after this call.
create or replace function public.fb_ai_consume(p_user uuid, p_limit integer)
returns table (allowed boolean, used integer)
language plpgsql
set search_path = public
as $$
declare
  v_day   date := (now() at time zone 'utc')::date;
  v_calls integer;
begin
  if p_limit is null or p_limit <= 0 then
    return query select false, 0;
    return;
  end if;

  insert into public.ai_usage as u (user_id, day, calls)
  values (p_user, v_day, 1)
  on conflict (user_id, day) do update
    set calls = u.calls + 1, updated_at = now()
    where u.calls < p_limit
  returning u.calls into v_calls;

  if v_calls is null then
    -- At the limit: the row was left as it is.
    select u.calls into v_calls from public.ai_usage u where u.user_id = p_user and u.day = v_day;
    return query select false, coalesce(v_calls, p_limit);
    return;
  end if;

  if v_calls = 1 then
    -- First request of the day: drop this user's old rows.
    delete from public.ai_usage u where u.user_id = p_user and u.day < v_day - 30;
  end if;

  return query select true, v_calls;
end;
$$;

grant execute on function public.fb_ai_consume(uuid, integer) to service_role;

-- ── agent_runs ────────────────────────────────────────────────────────────────

create table if not exists public.agent_runs (
  user_id          uuid        not null references auth.users(id) on delete cascade,
  run_id           text        not null check (char_length(run_id) between 8 and 128),
  instruction_hash text        not null,
  status           text        not null default 'running' check (status in ('running', 'done', 'interrupted')),
  journal          jsonb       not null default '[]'::jsonb,
  reply            jsonb,
  undo_status      text        check (undo_status in ('running', 'done')),
  undo_result      jsonb,
  undo_started_at  timestamptz,
  undo_token       uuid,
  created_at       timestamptz not null default now(),
  heartbeat_at     timestamptz not null default now(),
  primary key (user_id, run_id)
);

-- For a database that ran an earlier version of this file, before the column existed.
alter table public.agent_runs add column if not exists undo_token uuid;

alter table public.agent_runs enable row level security;
revoke all on public.agent_runs from anon, authenticated;
grant select, insert, update, delete on public.agent_runs to service_role;

-- Claim a run id, or say what already happened to it.
--   claimed      the id is new: the caller now owns the run
--   replay       the id finished earlier: send `reply` again
--   running      the id is being worked on right now
--   mismatch     the id was used for a different instruction
--   interrupted  the earlier run stopped reporting. It is closed here, so it can write
--                nothing more, and `journal` is what it recorded
create or replace function public.fb_agent_run_claim(
  p_user uuid,
  p_run text,
  p_instruction_hash text,
  p_stale_seconds integer,
  p_retention_days integer
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_row public.agent_runs;
begin
  -- Old rows go, except one whose undo is in progress: that undo still has its result to
  -- store. An undo that started more than p_stale_seconds ago has died and keeps nothing.
  delete from public.agent_runs
  where user_id = p_user and created_at < now() - make_interval(days => p_retention_days)
    and (undo_status is distinct from 'running'
         or undo_started_at <= now() - make_interval(secs => p_stale_seconds));

  insert into public.agent_runs (user_id, run_id, instruction_hash)
  values (p_user, p_run, p_instruction_hash)
  on conflict (user_id, run_id) do nothing;
  if found then
    return jsonb_build_object('outcome', 'claimed');
  end if;

  select * into v_row from public.agent_runs
  where user_id = p_user and run_id = p_run
  for update;
  if not found then
    -- Deleted between the two statements. Treat the id as busy: the caller can retry.
    return jsonb_build_object('outcome', 'running');
  end if;

  if v_row.instruction_hash <> p_instruction_hash then
    return jsonb_build_object('outcome', 'mismatch');
  end if;

  if v_row.status = 'running' then
    if v_row.heartbeat_at > now() - make_interval(secs => p_stale_seconds) then
      return jsonb_build_object('outcome', 'running');
    end if;
    update public.agent_runs set status = 'interrupted'
    where user_id = p_user and run_id = p_run;
    return jsonb_build_object('outcome', 'interrupted', 'journal', v_row.journal);
  end if;

  if v_row.status = 'done' and v_row.reply is not null then
    return jsonb_build_object('outcome', 'replay', 'reply', v_row.reply);
  end if;
  return jsonb_build_object('outcome', 'interrupted', 'journal', v_row.journal);
end;
$$;

-- Add one journal entry. False means the run is no longer running (a retry closed it),
-- and the caller must make no further changes.
create or replace function public.fb_agent_run_append(p_user uuid, p_run text, p_entry jsonb)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  update public.agent_runs
  set journal = journal || jsonb_build_array(p_entry), heartbeat_at = now()
  where user_id = p_user and run_id = p_run and status = 'running';
  return found;
end;
$$;

-- Store the reply and close the run. False means it was already closed.
create or replace function public.fb_agent_run_finish(p_user uuid, p_run text, p_reply jsonb)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  update public.agent_runs
  set status = 'done', reply = p_reply, heartbeat_at = now()
  where user_id = p_user and run_id = p_run and status = 'running';
  return found;
end;
$$;

-- Give back a claim that did nothing, so the same id can be claimed again later. Used
-- when the daily limit refuses a run before it starts: storing that refusal as the
-- run's reply would answer every repeat of the id with it, even after the limit resets.
-- Only a running run with an empty journal is removed. False means the row was kept.
create or replace function public.fb_agent_run_abandon(p_user uuid, p_run text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  delete from public.agent_runs
  where user_id = p_user and run_id = p_run
    and status = 'running' and jsonb_array_length(journal) = 0;
  return found;
end;
$$;

-- Claim the undo of a run, or say why not.
--   claimed      the caller now owns the undo: `journal` says what to put back, and `token`
--                names this claim. Finishing or releasing the undo needs the token, so an
--                undo that went stale and was taken over cannot close the new one
--   replay       it was undone before: `result` is what that undo reported. An undo that
--                could not write a card back stores nothing (see fb_agent_run_release_undo),
--                so it is never replayed
--   not_found    no such run for this user
--   run_active   the run is still going
--   undo_active  another undo of this run is in progress
create or replace function public.fb_agent_run_begin_undo(
  p_user uuid,
  p_run text,
  p_stale_seconds integer,
  p_undo_stale_seconds integer
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_row   public.agent_runs;
  v_token uuid := gen_random_uuid();
begin
  select * into v_row from public.agent_runs
  where user_id = p_user and run_id = p_run
  for update;
  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;

  if v_row.status = 'running' then
    if v_row.heartbeat_at > now() - make_interval(secs => p_stale_seconds) then
      return jsonb_build_object('outcome', 'run_active');
    end if;
    -- The run stopped reporting. Close it first, so it cannot change a card while the
    -- undo is putting cards back.
    update public.agent_runs set status = 'interrupted'
    where user_id = p_user and run_id = p_run;
  end if;

  if v_row.undo_status = 'done' then
    return jsonb_build_object('outcome', 'replay', 'result', v_row.undo_result);
  end if;
  if v_row.undo_status = 'running'
     and v_row.undo_started_at > now() - make_interval(secs => p_undo_stale_seconds) then
    return jsonb_build_object('outcome', 'undo_active');
  end if;

  update public.agent_runs set undo_status = 'running', undo_started_at = now(), undo_token = v_token
  where user_id = p_user and run_id = p_run;
  return jsonb_build_object('outcome', 'claimed', 'journal', v_row.journal, 'token', v_token);
end;
$$;

-- An earlier version of this file had these two without the token. "create or replace" would
-- keep the old ones beside the new ones, because their arguments differ.
drop function if exists public.fb_agent_run_finish_undo(uuid, text, jsonb);
drop function if exists public.fb_agent_run_release_undo(uuid, text);

-- Store what the undo did. False means p_token does not hold an undo of this run.
create or replace function public.fb_agent_run_finish_undo(p_user uuid, p_run text, p_token uuid, p_result jsonb)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  update public.agent_runs
  set undo_status = 'done', undo_result = p_result
  where user_id = p_user and run_id = p_run and undo_status = 'running' and undo_token = p_token;
  return found;
end;
$$;

-- Give up an undo that did not finish the job (a card could not be written back), with
-- nothing stored, so the next undo of the run starts again at once instead of replaying
-- a half-done result. False means p_token does not hold an undo of this run.
create or replace function public.fb_agent_run_release_undo(p_user uuid, p_run text, p_token uuid)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  update public.agent_runs
  set undo_status = null, undo_started_at = null, undo_token = null
  where user_id = p_user and run_id = p_run and undo_status = 'running' and undo_token = p_token;
  return found;
end;
$$;

-- An earlier version of this file revoked EXECUTE from the three roles named here. Put it
-- back for a database that ran it, because "create or replace" keeps a function's old
-- rights. The design notes at the top say why it must not be revoked.
grant execute on function
  public.fb_ai_consume(uuid, integer),
  public.fb_agent_run_claim(uuid, text, text, integer, integer),
  public.fb_agent_run_append(uuid, text, jsonb),
  public.fb_agent_run_finish(uuid, text, jsonb),
  public.fb_agent_run_begin_undo(uuid, text, integer, integer),
  public.fb_agent_run_finish_undo(uuid, text, uuid, jsonb),
  public.fb_agent_run_abandon(uuid, text),
  public.fb_agent_run_release_undo(uuid, text, uuid)
to public, anon, authenticated;

grant execute on function public.fb_agent_run_claim(uuid, text, text, integer, integer) to service_role;
grant execute on function public.fb_agent_run_append(uuid, text, jsonb) to service_role;
grant execute on function public.fb_agent_run_finish(uuid, text, jsonb) to service_role;
grant execute on function public.fb_agent_run_begin_undo(uuid, text, integer, integer) to service_role;
grant execute on function public.fb_agent_run_finish_undo(uuid, text, uuid, jsonb) to service_role;
grant execute on function public.fb_agent_run_abandon(uuid, text) to service_role;
grant execute on function public.fb_agent_run_release_undo(uuid, text, uuid) to service_role;
