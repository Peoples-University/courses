-- Videos that staff add to a week's Videos page, on top of the course's
-- built-in list.
--
-- Two kinds:
--   'upload'   a video file a facilitator uploads from their computer. The
--              page sends it straight to the course Drive (Videos/Originals),
--              plus a copy cut into parts under 7 MB (Videos/Video Playback
--              Parts/<title>), which is how the site plays videos.
--   'youtube'  a YouTube link. The row starts 'pending'; the video worker
--              (scripts/videos/fetch.mjs) downloads it, saves the full file
--              and its parts in the same Drive folders, reads its captions
--              into a transcript and marks the row 'ready'.
--
-- Members see ready videos of their course; staff see every row and add,
-- edit, reorder and remove them. Only the server (service role) fills in
-- what the worker found.

create table public.course_videos (
  id            uuid primary key default gen_random_uuid(),
  course_id     uuid not null references public.courses (id) on delete cascade,
  week_key      text not null,
  position      integer not null default 0,
  source        text not null check (source in ('youtube', 'upload')),
  yt            text check (yt is null or yt ~ '^[A-Za-z0-9_-]{11}$'),
  title         text not null default '',
  sub           text not null default '',          -- series or subtitle line
  creator       text not null default '',
  creator_url   text not null default '',
  len           integer not null default 0,        -- seconds
  drive_file    text,                              -- the full file in Videos/Originals
  parts         text[] not null default '{}',      -- playback parts, in order
  transcript    jsonb,                             -- [[seconds, "text"], ...]
  status        text not null default 'pending' check (status in ('pending', 'working', 'ready', 'failed')),
  error         text,
  attempts      integer not null default 0,
  added_by      uuid references public.profiles (id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (source <> 'youtube' or yt is not null)
);
create index course_videos_week on public.course_videos (course_id, week_key, position);
create index course_videos_waiting on public.course_videos (status) where status in ('pending', 'working');

-- Staff may change only what a person decides (title, lines, order, week,
-- transcript). The Drive files and the worker's state come from the server.
create or replace function public.guard_course_video() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.added_by := auth.uid();
    new.created_at := now();
    new.attempts := 0;
    new.error := null;
    if new.source = 'youtube' then
      -- the worker fills these in
      new.status := 'pending';
      new.drive_file := null;
      new.parts := '{}';
    else
      -- an upload arrives with its Drive files already made
      new.status := case when coalesce(array_length(new.parts, 1), 0) > 0 then 'ready' else 'failed' end;
    end if;
    return new;
  end if;
  new.id := old.id;
  new.course_id := old.course_id;
  new.source := old.source;
  new.yt := old.yt;
  new.drive_file := old.drive_file;
  new.parts := old.parts;
  new.added_by := old.added_by;
  new.created_at := old.created_at;
  new.attempts := old.attempts;
  -- staff may ask for a failed YouTube video to be tried again
  if old.status = 'failed' and new.status = 'pending' and old.source = 'youtube' then
    new.error := null;
  else
    new.status := old.status;
    new.error := old.error;
  end if;
  return new;
end $$;
create trigger course_videos_guard before insert or update on public.course_videos
  for each row execute function public.guard_course_video();

alter table public.course_videos enable row level security;

create policy course_videos_read on public.course_videos for select to authenticated
  using (public.is_staff(course_id) or (status = 'ready' and public.is_member(course_id)));
create policy course_videos_add on public.course_videos for insert to authenticated
  with check (public.is_staff(course_id));
create policy course_videos_edit on public.course_videos for update to authenticated
  using (public.is_staff(course_id))
  with check (public.is_staff(course_id));
create policy course_videos_remove on public.course_videos for delete to authenticated
  using (public.is_staff(course_id));

grant select, insert, update, delete on public.course_videos to authenticated;
grant select, insert, update, delete on public.course_videos to service_role;
