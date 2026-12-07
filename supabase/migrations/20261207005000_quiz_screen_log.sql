-- Quiz screen log: how many times each person clicked or switched away from
-- the quiz while taking it (window lost focus, switched tab or app, or left
-- full screen), so facilitators and the Course Lead can see it live.
--
-- One row per person per quiz opening (window_at is when staff opened the quiz,
-- in milliseconds, as the app keeps it). The person taking the quiz writes
-- their own row; staff read everyone's. Counts can only go up, and a submitted
-- row can't be changed, so nobody can wipe their own record.

create table public.quiz_screen_log (
  course_id     uuid not null references public.courses (id) on delete cascade,
  week_key      text not null,
  user_id       uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  window_at     bigint not null,
  started_at    timestamptz not null default now(),
  submitted_at  timestamptz,
  away_count    integer not null default 0 check (away_count >= 0),
  away          jsonb not null default '[]'::jsonb,   -- [{"why": "...", "at": seconds into the quiz}]
  secs          integer,                              -- time taken, once submitted
  score         text,                                 -- auto-scored part, e.g. "7/10"
  updated_at    timestamptz not null default now(),
  primary key (course_id, week_key, user_id, window_at)
);
create index quiz_screen_log_week on public.quiz_screen_log (course_id, week_key, window_at);

create or replace function public.guard_quiz_screen_log() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.started_at := now();
    return new;
  end if;
  if old.submitted_at is not null then
    raise exception 'This quiz has already been submitted';
  end if;
  new.user_id := old.user_id;
  new.course_id := old.course_id;
  new.week_key := old.week_key;
  new.window_at := old.window_at;
  new.started_at := old.started_at;
  if new.away_count < old.away_count then
    new.away_count := old.away_count;
  end if;
  if jsonb_array_length(new.away) < jsonb_array_length(old.away) then
    new.away := old.away;
  end if;
  return new;
end $$;
create trigger quiz_screen_log_guard before insert or update on public.quiz_screen_log
  for each row execute function public.guard_quiz_screen_log();

alter table public.quiz_screen_log enable row level security;

create policy screen_log_read on public.quiz_screen_log for select to authenticated
  using (user_id = auth.uid() or public.is_staff(course_id));
create policy screen_log_insert on public.quiz_screen_log for insert to authenticated
  with check (user_id = auth.uid() and public.can_contribute(course_id));
create policy screen_log_update on public.quiz_screen_log for update to authenticated
  using (user_id = auth.uid() and submitted_at is null)
  with check (user_id = auth.uid());

grant select, insert, update on public.quiz_screen_log to authenticated;
