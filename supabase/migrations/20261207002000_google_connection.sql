-- The Google account the course uses to read its Drive files (reading PDFs,
-- video copies, slide decks) and to sync the Course Syllabus Doc and slide
-- notes. The Course Lead connects it once from the app; the "google" edge
-- function keeps the refresh token here and uses it on members' behalf.
--
-- Server only: row-level security is on with no policies, and signed-in users
-- have no privileges at all, so the token never reaches a browser.

create table public.google_connection (
  course_id      uuid primary key references public.courses (id) on delete cascade,
  refresh_token  text not null,
  email          text,
  scopes         text,
  connected_by   uuid references public.profiles (id) on delete set null,
  connected_at   timestamptz not null default now()
);
alter table public.google_connection enable row level security;
revoke all on public.google_connection from anon, authenticated;
