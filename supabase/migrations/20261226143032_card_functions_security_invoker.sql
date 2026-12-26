-- fb_add_card and fb_mutate_card run with the caller's own rights.
--
-- They were SECURITY DEFINER and take the user id as a parameter, so they did
-- not go through row level security. As SECURITY INVOKER the owner policies on
-- app_state and cards apply. The API calls them with the service role, which
-- bypasses those policies, so nothing changes for it.
--
-- Do not close a function like this by revoking EXECUTE from anon or
-- authenticated alone: on supabase/postgres 17.6.1.106 (supautils with
-- hint_roles set) a denied function call crashes the database server.
--
-- Safe to run more than once.

alter function public.fb_add_card(uuid, jsonb) security invoker;
alter function public.fb_add_card(uuid, jsonb) set search_path = public, pg_temp;

alter function public.fb_mutate_card(uuid, text, bigint, jsonb, text) security invoker;
alter function public.fb_mutate_card(uuid, text, bigint, jsonb, text) set search_path = public, pg_temp;
