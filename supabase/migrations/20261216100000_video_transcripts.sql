-- Transcripts for videos without YouTube captions (uploads, or YouTube videos
-- that have none). The video worker transcribes the audio with Whisper when
-- needs_transcript is true, then saves the transcript and clears the flag.
-- Uploads ask for one when added; staff can ask again ("Make Transcript").
alter table public.course_videos add column needs_transcript boolean not null default false;
alter table public.course_videos add column transcript_error text;
update public.course_videos set needs_transcript = true
  where source = 'upload' and status = 'ready' and transcript is null;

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
    new.transcript_error := null;
    if new.source = 'youtube' then
      new.status := 'pending';
      new.drive_file := null;
      new.parts := '{}';
      new.needs_transcript := false;   -- the worker asks for one if YouTube has no captions
    else
      new.status := case when coalesce(array_length(new.parts, 1), 0) > 0 then 'ready' else 'failed' end;
      new.needs_transcript := new.transcript is null;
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
  if new.needs_transcript and not old.needs_transcript then
    new.transcript_error := null;      -- staff asked for a (new) transcript
  else
    new.transcript_error := old.transcript_error;
  end if;
  if old.status = 'failed' and new.status = 'pending' and old.source = 'youtube' then
    new.error := null;
  else
    new.status := old.status;
    new.error := old.error;
  end if;
  return new;
end $$;
