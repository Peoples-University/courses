-- Ready-made reading voices.
--
-- Each reading gets two natural (Kokoro) voices made in advance, so they play
-- straight away instead of being made in the listener's browser. The reading
-- page cuts the text into the same short pieces it reads aloud and, when a
-- facilitator or the Course Lead opens it, asks for any piece that isn't made
-- yet (tts_chunks, status 'pending', with the piece's phonemes). The "Make
-- reading voices" GitHub workflow makes the audio for pending pieces, stores
-- it in the private "tts" storage bucket at <course id>/<voice>/<hash>.mp3 and
-- marks the piece 'done'. hash is the first 32 hex digits of
-- sha256(voice + newline + text), so a corrected piece of text gets new audio.
--
-- Only members of the course can download the audio; only the server writes it.

create table public.tts_chunks (
  course_id     uuid not null references public.courses (id) on delete cascade,
  voice         text not null check (voice ~ '^[a-z]{2}_[a-z]+$'),
  hash          text not null check (hash ~ '^[0-9a-f]{32}$'),
  ph            text not null check (length(ph) between 1 and 2000),
  status        text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  error         text,
  bytes         integer,
  secs          numeric,
  requested_by  uuid default auth.uid() references public.profiles (id) on delete set null,
  created_at    timestamptz not null default now(),
  done_at       timestamptz,
  primary key (course_id, voice, hash)
);
create index tts_chunks_pending on public.tts_chunks (created_at) where status = 'pending';

-- Staff can only ask for pieces; the server (service role) marks them made.
create or replace function public.guard_tts_chunk() returns trigger
language plpgsql as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  new.status := 'pending';
  new.error := null;
  new.bytes := null;
  new.secs := null;
  new.done_at := null;
  new.requested_by := auth.uid();
  return new;
end $$;
create trigger tts_chunks_guard before insert or update on public.tts_chunks
  for each row execute function public.guard_tts_chunk();

alter table public.tts_chunks enable row level security;
create policy tts_chunks_staff_read on public.tts_chunks for select to authenticated
  using (public.is_staff(course_id));
create policy tts_chunks_staff_ask on public.tts_chunks for insert to authenticated
  with check (public.is_staff(course_id));
-- A failed piece can be asked for again.
create policy tts_chunks_staff_retry on public.tts_chunks for update to authenticated
  using (public.is_staff(course_id) and status = 'failed')
  with check (public.is_staff(course_id));
grant select, insert, update on public.tts_chunks to authenticated;

-- Which of these pieces are made (or waiting)? Any member can ask, so
-- listeners know which pieces to download. Returns nothing else about them.
create or replace function public.tts_status(c uuid, v text, hashes text[])
returns table (hash text, status text)
language sql stable security definer set search_path = public as $$
  select t.hash, t.status from public.tts_chunks t
  where public.is_member(c) and t.course_id = c and t.voice = v and t.hash = any (hashes[1:2000])
$$;
grant execute on function public.tts_status(uuid, text, text[]) to authenticated;

-- The audio files: private bucket, readable by the course's members.
insert into storage.buckets (id, name, public) values ('tts', 'tts', false)
  on conflict (id) do nothing;
create policy tts_audio_members_read on storage.objects for select to authenticated
  using (bucket_id = 'tts' and public.is_member(((storage.foldername(name))[1])::uuid));
