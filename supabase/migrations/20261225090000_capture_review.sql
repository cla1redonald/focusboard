-- Capture review: expiry that starts when an item was first shown, a recoverable
-- "expired" state, and a revision counter so two devices cannot overwrite each
-- other's decisions on the same capture.
--
-- Safe to run more than once. The app and the API both work without it:
-- nothing expires and decisions are written without the revision check.

alter table public.capture_queue
  add column if not exists first_shown_at timestamptz,
  add column if not exists expired_at timestamptz,
  add column if not exists rev integer not null default 0;

comment on column public.capture_queue.first_shown_at is
  'When the item was first on screen in the web inbox. The retention clock starts here, not at created_at. Null = not seen yet, so it cannot expire.';
comment on column public.capture_queue.expired_at is
  'When an unreviewed item passed its retention period. The row is kept and can be restored.';
comment on column public.capture_queue.rev is
  'Bumped by a trigger on every update. Writers that change parsed_cards compare it first.';

-- The status check was written inline in the first migration, so its name was
-- chosen by Postgres. Find whichever check mentions status and replace it.
do $$
declare
  c record;
begin
  for c in
    select con.conname
      from pg_constraint con
      join pg_attribute att
        on att.attrelid = con.conrelid and att.attnum = any (con.conkey)
     where con.conrelid = 'public.capture_queue'::regclass
       and con.contype = 'c'
       and att.attname = 'status'
  loop
    execute format('alter table public.capture_queue drop constraint %I', c.conname);
  end loop;
end
$$;

alter table public.capture_queue
  add constraint capture_queue_status_check
  check (status in ('pending', 'processing', 'ready', 'auto_added', 'dismissed', 'expired'));

-- One place that bumps rev, whoever writes: the web app, the API or the
-- processing function. A writer cannot forget it and cannot set it backwards.
create or replace function public.capture_queue_bump_rev()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.rev := coalesce(old.rev, 0) + 1;
  return new;
end
$$;

drop trigger if exists capture_queue_bump_rev on public.capture_queue;
create trigger capture_queue_bump_rev
  before update on public.capture_queue
  for each row execute function public.capture_queue_bump_rev();

-- The expiry sweep looks for shown, open items per user.
create index if not exists idx_capture_queue_user_first_shown
  on public.capture_queue (user_id, first_shown_at)
  where first_shown_at is not null;
