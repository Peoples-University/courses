-- Political Economy 101 course app: initial schema and privacy rules.
--
-- Roles in a course: participant, facilitator, lead (the Course Lead), visitor.
-- Every table has row-level security (RLS). The rules below are the source of
-- truth for who can see what; the web page only decides what to show.
--
-- Privacy summary (from the course plan):
--   * Annotations and slide notes are private to their owner unless shared with
--     chosen participants or with the facilitator team. The Course Lead sees
--     every annotation set and every shared slide note.
--   * Facilitator annotation sets are visible to everyone in the course,
--     visitors included. Visitors cannot annotate, submit answers or take quizzes.
--   * The Class List, Evaluations, Approvals and quiz answer keys are staff-only
--     (facilitators and the Course Lead).
--   * Practice answers, quiz attempts and their grades are visible to the
--     participant who wrote them and to staff.

------------------------------------------------------------------------------
-- Types
------------------------------------------------------------------------------
create type public.member_role as enum ('participant', 'facilitator', 'lead', 'visitor');
create type public.member_status as enum ('pending', 'approved', 'declined', 'removed');

------------------------------------------------------------------------------
-- Generic helpers
------------------------------------------------------------------------------
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

------------------------------------------------------------------------------
-- People and courses
------------------------------------------------------------------------------
create table public.courses (
  id          uuid primary key default gen_random_uuid(),
  slug        text not null unique check (slug ~ '^[a-z0-9-]+$'),
  title       text not null,
  created_at  timestamptz not null default now()
);

-- Public-ish profile: only a display name and picture. Email addresses stay in
-- auth.users and are shown to staff only, through course_roster().
create table public.profiles (
  id            uuid primary key references auth.users (id) on delete cascade,
  display_name  text not null default '',
  avatar_url    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create trigger profiles_touch before update on public.profiles
  for each row execute function public.touch_updated_at();

-- A profile is created automatically when someone first signs in.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name, avatar_url)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'full_name',
             new.raw_user_meta_data ->> 'name',
             split_part(coalesce(new.email, ''), '@', 1)),
    new.raw_user_meta_data ->> 'avatar_url'
  )
  on conflict (id) do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create table public.course_members (
  course_id       uuid not null references public.courses (id) on delete cascade,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  role            public.member_role not null default 'participant',
  status          public.member_status not null default 'pending',
  tag             text check (tag is null or tag ~ '^\S+$'),  -- facilitator name tag, no spaces
  requested_at    timestamptz not null default now(),
  decided_at      timestamptz,
  decided_by      uuid references public.profiles (id),
  decline_reason  text,
  primary key (course_id, user_id)
);
-- One Course Lead per course.
create unique index one_lead_per_course on public.course_members (course_id)
  where role = 'lead' and status = 'approved';
-- Facilitator tags are unique within a course.
create unique index unique_tag_per_course on public.course_members (course_id, lower(tag))
  where tag is not null;

-- Invitations by email, made by the Course Lead. Visitors are invited this way.
create table public.invitations (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid not null references public.courses (id) on delete cascade,
  email        text not null check (email = lower(email)),
  role         public.member_role not null default 'participant',
  created_by   uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  accepted_at  timestamptz,
  unique (course_id, email)
);

------------------------------------------------------------------------------
-- Role helpers (security definer, so policies can call them without recursion)
------------------------------------------------------------------------------
create or replace function public.my_role(c uuid) returns public.member_role
language sql stable security definer set search_path = public as $$
  select role from public.course_members
  where course_id = c and user_id = auth.uid() and status = 'approved'
$$;

create or replace function public.is_member(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.my_role(c) is not null
$$;

create or replace function public.is_staff(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.my_role(c) in ('facilitator', 'lead'), false)
$$;

create or replace function public.is_lead(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.my_role(c) = 'lead', false)
$$;

-- Participants and staff can write their own work; visitors cannot.
create or replace function public.can_contribute(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.my_role(c) in ('participant', 'facilitator', 'lead'), false)
$$;

-- Two people share a course (used to show display names to classmates).
create or replace function public.shares_course_with(other uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.course_members a
    join public.course_members b on a.course_id = b.course_id
    where a.user_id = auth.uid() and a.status = 'approved'
      and b.user_id = other and b.status in ('approved', 'pending')
  )
$$;

------------------------------------------------------------------------------
-- Joining a course
------------------------------------------------------------------------------
-- Called by the page after sign-in. An invitation for the signed-in email is
-- accepted straight away with its role; otherwise a pending join request is
-- created for the Course Lead to approve.
create or replace function public.join_course(course_slug text) returns public.member_status
language plpgsql security definer set search_path = public as $$
declare
  c        uuid;
  my_email text;
  inv      public.invitations;
  existing public.member_status;
begin
  if auth.uid() is null then
    raise exception 'Not signed in';
  end if;
  select id into c from public.courses where slug = course_slug;
  if c is null then
    raise exception 'No such course';
  end if;
  select status into existing from public.course_members where course_id = c and user_id = auth.uid();
  if existing is not null and existing <> 'removed' then
    return existing;
  end if;

  select lower(email) into my_email from auth.users where id = auth.uid();
  select * into inv from public.invitations where course_id = c and email = my_email;

  if inv.id is not null then
    insert into public.course_members (course_id, user_id, role, status, decided_at)
    values (c, auth.uid(), inv.role, 'approved', now())
    on conflict (course_id, user_id) do update
      set role = excluded.role, status = 'approved', decided_at = now();
    update public.invitations set accepted_at = now() where id = inv.id;
    return 'approved';
  end if;

  insert into public.course_members (course_id, user_id, role, status)
  values (c, auth.uid(), 'participant', 'pending')
  on conflict (course_id, user_id) do update set status = 'pending', requested_at = now();
  return 'pending';
end $$;

-- Staff view of the people in a course, with email addresses.
create or replace function public.course_roster(c uuid)
returns table (user_id uuid, display_name text, email text, role public.member_role,
               status public.member_status, tag text, requested_at timestamptz)
language sql stable security definer set search_path = public as $$
  select m.user_id, p.display_name, u.email::text, m.role, m.status, m.tag, m.requested_at
  from public.course_members m
  join public.profiles p on p.id = m.user_id
  join auth.users u on u.id = m.user_id
  where m.course_id = c and public.is_staff(c)
  order by m.status, p.display_name
$$;

------------------------------------------------------------------------------
-- Course content (weeks, syllabus, readings list, problems, decks, settings)
------------------------------------------------------------------------------
-- Stored as JSON documents keyed by name, e.g. 'global', 'week:s3', 'syllabus'.
-- Everyone in the course reads them; staff write them. Changes that need the
-- Course Lead's approval go through public.approvals first.
create table public.course_content (
  course_id   uuid not null references public.courses (id) on delete cascade,
  key         text not null,
  data        jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now(),
  updated_by  uuid references public.profiles (id),
  primary key (course_id, key)
);
create trigger course_content_touch before update on public.course_content
  for each row execute function public.touch_updated_at();

-- Converted text of each reading (from its PDF in Google Drive).
create table public.reading_texts (
  course_id    uuid not null references public.courses (id) on delete cascade,
  reading_key  text not null,               -- e.g. 's3:r1'
  version      int not null default 1,
  body         jsonb not null,              -- paragraphs, notes, headings
  updated_at   timestamptz not null default now(),
  updated_by   uuid references public.profiles (id),
  primary key (course_id, reading_key)
);
create trigger reading_texts_touch before update on public.reading_texts
  for each row execute function public.touch_updated_at();

-- Facilitators' corrections to a reading's text. Everyone sees them.
create table public.corrections (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid not null references public.courses (id) on delete cascade,
  reading_key  text not null,
  anchor       jsonb not null,               -- text position and quote
  original     text not null,
  fix          text not null,
  note         text,
  created_by   uuid not null default auth.uid() references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create trigger corrections_touch before update on public.corrections
  for each row execute function public.touch_updated_at();

------------------------------------------------------------------------------
-- Annotations
------------------------------------------------------------------------------
create table public.annotation_sets (
  id                 uuid primary key default gen_random_uuid(),
  course_id          uuid not null references public.courses (id) on delete cascade,
  owner_id           uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  name               text not null,
  is_facilitator_set boolean not null default false,  -- e.g. "Facilitator notes"; visible to all
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create trigger annotation_sets_touch before update on public.annotation_sets
  for each row execute function public.touch_updated_at();

create table public.annotation_set_shares (
  id           uuid primary key default gen_random_uuid(),
  set_id       uuid not null references public.annotation_sets (id) on delete cascade,
  target_user  uuid references public.profiles (id) on delete cascade,
  to_staff     boolean not null default false,
  created_at   timestamptz not null default now(),
  check ((target_user is not null) <> to_staff)
);
create unique index annotation_set_shares_once
  on public.annotation_set_shares (set_id, coalesce(target_user, '00000000-0000-0000-0000-000000000000'::uuid));

create or replace function public.can_see_set(s uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.annotation_sets a
    where a.id = s and public.is_member(a.course_id) and (
         a.owner_id = auth.uid()
      or public.is_lead(a.course_id)
      or a.is_facilitator_set
      or exists (select 1 from public.annotation_set_shares sh
                 where sh.set_id = a.id
                   and (sh.target_user = auth.uid()
                        or (sh.to_staff and public.is_staff(a.course_id))))
    )
  )
$$;

-- Owner of a personal set, or any staff member for a facilitator set.
create or replace function public.can_write_set(s uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.annotation_sets a
    where a.id = s and public.can_contribute(a.course_id) and (
         (not a.is_facilitator_set and a.owner_id = auth.uid())
      or (a.is_facilitator_set and public.is_staff(a.course_id))
    )
  )
$$;

create table public.annotations (
  id           uuid primary key default gen_random_uuid(),
  set_id       uuid not null references public.annotation_sets (id) on delete cascade,
  course_id    uuid not null references public.courses (id) on delete cascade,
  reading_key  text not null,
  author_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  kind         text not null check (kind in ('highlight', 'underline', 'bold', 'comment')),
  color        text,
  anchor       jsonb not null,
  body         text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index annotations_reading on public.annotations (course_id, reading_key);
create trigger annotations_touch before update on public.annotations
  for each row execute function public.touch_updated_at();

-- "Ask Facilitators": a participant's question on a passage, with replies.
create table public.reader_questions (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid not null references public.courses (id) on delete cascade,
  reading_key  text not null,
  author_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  anchor       jsonb not null,
  quote        text,
  body         text not null,
  resolved     boolean not null default false,
  created_at   timestamptz not null default now()
);

create table public.reader_question_replies (
  id           uuid primary key default gen_random_uuid(),
  question_id  uuid not null references public.reader_questions (id) on delete cascade,
  author_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  body         text not null,
  created_at   timestamptz not null default now()
);

------------------------------------------------------------------------------
-- Slide notes
------------------------------------------------------------------------------
create table public.slide_notes (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid not null references public.courses (id) on delete cascade,
  deck_key     text not null,          -- e.g. 's3'
  slide_index  int not null,
  owner_id     uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  body         text not null default '',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create trigger slide_notes_touch before update on public.slide_notes
  for each row execute function public.touch_updated_at();

create table public.slide_note_shares (
  id           uuid primary key default gen_random_uuid(),
  note_id      uuid not null references public.slide_notes (id) on delete cascade,
  target_user  uuid references public.profiles (id) on delete cascade,
  to_staff     boolean not null default false,
  created_at   timestamptz not null default now(),
  check ((target_user is not null) <> to_staff)
);

create or replace function public.can_see_slide_note(n uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.slide_notes s
    where s.id = n and public.is_member(s.course_id) and (
         s.owner_id = auth.uid()
      or exists (select 1 from public.slide_note_shares sh
                 where sh.note_id = s.id
                   and (sh.target_user = auth.uid()
                        or (sh.to_staff and public.is_staff(s.course_id))
                        or public.is_lead(s.course_id)))   -- the lead sees all shared notes
    )
  )
$$;

------------------------------------------------------------------------------
-- Reading progress
------------------------------------------------------------------------------
create table public.reading_progress (
  course_id    uuid not null references public.courses (id) on delete cascade,
  user_id      uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  reading_key  text not null,
  is_read      boolean not null default true,
  updated_at   timestamptz not null default now(),
  primary key (course_id, user_id, reading_key)
);

------------------------------------------------------------------------------
-- Practice, quizzes and grading
------------------------------------------------------------------------------
create table public.practice_answers (
  id            uuid primary key default gen_random_uuid(),
  course_id     uuid not null references public.courses (id) on delete cascade,
  week_key      text not null,
  item_id       text not null,         -- problem template or discussion question id
  user_id       uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  answer        jsonb not null,
  submitted_at  timestamptz not null default now()
);
create index practice_answers_week on public.practice_answers (course_id, week_key);

-- Staff-only answer keys, so participants can't read the answers.
-- data: {"questions": {"<id>": {"correct": "<choice>", "points": 1}, ...}}
create table public.quiz_keys (
  course_id   uuid not null references public.courses (id) on delete cascade,
  week_key    text not null,
  data        jsonb not null,
  updated_at  timestamptz not null default now(),
  primary key (course_id, week_key)
);

-- Is this week's quiz open? Staff open it in session by setting
-- course_content 'quiz:<week>' to {"open": true}.
create or replace function public.quiz_is_open(c uuid, week text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select (data ->> 'open')::boolean from public.course_content
                   where course_id = c and key = 'quiz:' || week), false)
$$;

create table public.quiz_attempts (
  id            uuid primary key default gen_random_uuid(),
  course_id     uuid not null references public.courses (id) on delete cascade,
  week_key      text not null,
  user_id       uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  started_at    timestamptz not null default now(),
  submitted_at  timestamptz,
  answers       jsonb not null default '{}'::jsonb,   -- {"mcq": {"<id>": "<choice>"}, "written": {"<id>": "text"}}
  events        jsonb not null default '[]'::jsonb,   -- tab/focus/fullscreen exits
  auto_score    numeric                               -- set only by submit_quiz()
);
create index quiz_attempts_week on public.quiz_attempts (course_id, week_key);

-- Participants can't set their own score: block direct writes to auto_score
-- and changes after submission.
create or replace function public.guard_quiz_attempt() returns trigger
language plpgsql as $$
begin
  -- Server functions (running as the database owner) may set the score.
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.auto_score := null;
    new.submitted_at := null;
  elsif tg_op = 'UPDATE' then
    if old.submitted_at is not null then
      raise exception 'This quiz attempt has already been submitted';
    end if;
    new.auto_score := old.auto_score;
    new.submitted_at := old.submitted_at;
    new.user_id := old.user_id;
    new.course_id := old.course_id;
    new.week_key := old.week_key;
    new.started_at := old.started_at;
  end if;
  return new;
end $$;
create trigger quiz_attempts_guard before insert or update on public.quiz_attempts
  for each row execute function public.guard_quiz_attempt();

-- Submit an attempt and score its multiple-choice part against the hidden key.
create or replace function public.submit_quiz(attempt uuid) returns numeric
language plpgsql security definer set search_path = public as $$
declare
  a     public.quiz_attempts;
  k     jsonb;
  score numeric := 0;
  q     record;
begin
  select * into a from public.quiz_attempts where id = attempt and user_id = auth.uid();
  if a.id is null then raise exception 'No such attempt'; end if;
  if a.submitted_at is not null then return a.auto_score; end if;
  select data into k from public.quiz_keys where course_id = a.course_id and week_key = a.week_key;
  for q in select key, value from jsonb_each(coalesce(k -> 'questions', '{}'::jsonb)) loop
    if a.answers -> 'mcq' ->> q.key = q.value ->> 'correct' then
      score := score + coalesce((q.value ->> 'points')::numeric, 1);
    end if;
  end loop;
  update public.quiz_attempts set submitted_at = now(), auto_score = score where id = a.id;
  return score;
end $$;

-- Facilitator grades and comments on practice answers and quiz attempts.
-- Everyone sees who wrote each one. You can edit only your own; staff can
-- remove anyone's.
create table public.feedback (
  id            uuid primary key default gen_random_uuid(),
  course_id     uuid not null references public.courses (id) on delete cascade,
  target_kind   text not null check (target_kind in ('practice', 'quiz')),
  target_id     uuid not null,
  question_id   text,
  points        numeric,
  body          text,
  author_id     uuid not null default auth.uid() references public.profiles (id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index feedback_target on public.feedback (target_kind, target_id);
create trigger feedback_touch before update on public.feedback
  for each row execute function public.touch_updated_at();

create or replace function public.feedback_target_owner(kind text, target uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select case kind
    when 'practice' then (select user_id from public.practice_answers where id = target)
    when 'quiz'     then (select user_id from public.quiz_attempts where id = target)
  end
$$;

------------------------------------------------------------------------------
-- Staff-only records
------------------------------------------------------------------------------
create table public.class_list (
  id            uuid primary key default gen_random_uuid(),
  course_id     uuid not null references public.courses (id) on delete cascade,
  user_id       uuid references public.profiles (id) on delete set null,
  name          text not null,
  email         text,
  phone         text,
  access_needs  text,
  dietary       text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create trigger class_list_touch before update on public.class_list
  for each row execute function public.touch_updated_at();

create table public.evaluations (
  id               uuid primary key default gen_random_uuid(),
  course_id        uuid not null references public.courses (id) on delete cascade,
  subject_user_id  uuid references public.profiles (id) on delete set null,
  subject_name     text,
  author_id        uuid not null default auth.uid() references public.profiles (id),
  body             text not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create trigger evaluations_touch before update on public.evaluations
  for each row execute function public.touch_updated_at();

-- Changes facilitators submit for the Course Lead's approval.
create table public.approvals (
  id            uuid primary key default gen_random_uuid(),
  course_id     uuid not null references public.courses (id) on delete cascade,
  requested_by  uuid not null default auth.uid() references public.profiles (id),
  kind          text not null,           -- e.g. 'week.edit', 'reading.add', 'member.add'
  summary       text,
  payload       jsonb not null,
  status        text not null default 'waiting'
                check (status in ('waiting', 'approved', 'declined', 'withdrawn')),
  reason        text,
  decided_by    uuid references public.profiles (id),
  decided_at    timestamptz,
  created_at    timestamptz not null default now()
);

------------------------------------------------------------------------------
-- Wiki
------------------------------------------------------------------------------
create table public.wiki_terms (
  id              uuid primary key default gen_random_uuid(),
  course_id       uuid not null references public.courses (id) on delete cascade,
  title           text not null,
  aliases         text[] not null default '{}',
  status          text not null default 'requested'
                  check (status in ('requested', 'approved', 'declined', 'withdrawn', 'deleted')),
  requested_by    uuid not null default auth.uid() references public.profiles (id),
  request_reason  text,
  decided_by      uuid references public.profiles (id),
  decline_reason  text,
  deleted_by      uuid references public.profiles (id),
  delete_reason   text,
  created_at      timestamptz not null default now()
);
create unique index wiki_terms_title on public.wiki_terms (course_id, lower(title));

create table public.wiki_revisions (
  id          uuid primary key default gen_random_uuid(),
  term_id     uuid not null references public.wiki_terms (id) on delete cascade,
  body        text not null,
  citations   jsonb not null default '[]'::jsonb,   -- each version keeps its own copy of quotes
  author_id   uuid not null default auth.uid() references public.profiles (id),
  created_at  timestamptz not null default now()
);

create table public.wiki_quotes (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid not null references public.courses (id) on delete cascade,
  user_id      uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  reading_key  text not null,
  anchor       jsonb not null,
  quote        text not null,
  created_at   timestamptz not null default now()
);

create or replace function public.can_see_term(t uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.wiki_terms w
    where w.id = t and public.is_member(w.course_id) and (
      w.status in ('approved', 'deleted') or w.requested_by = auth.uid() or public.is_staff(w.course_id))
  )
$$;

------------------------------------------------------------------------------
-- Google Drive access granted to approved members (server only; no policies)
------------------------------------------------------------------------------
create table public.drive_grants (
  id             uuid primary key default gen_random_uuid(),
  course_id      uuid not null references public.courses (id) on delete cascade,
  user_id        uuid not null references public.profiles (id) on delete cascade,
  email          text not null,
  folder_id      text not null,
  permission_id  text,
  granted_at     timestamptz,
  revoked_at     timestamptz,
  error          text,
  unique (course_id, user_id, folder_id)
);

------------------------------------------------------------------------------
-- Row-level security
------------------------------------------------------------------------------
alter table public.courses                 enable row level security;
alter table public.profiles                enable row level security;
alter table public.course_members          enable row level security;
alter table public.invitations             enable row level security;
alter table public.course_content          enable row level security;
alter table public.reading_texts           enable row level security;
alter table public.corrections             enable row level security;
alter table public.annotation_sets         enable row level security;
alter table public.annotation_set_shares   enable row level security;
alter table public.annotations             enable row level security;
alter table public.reader_questions        enable row level security;
alter table public.reader_question_replies enable row level security;
alter table public.slide_notes             enable row level security;
alter table public.slide_note_shares       enable row level security;
alter table public.reading_progress        enable row level security;
alter table public.practice_answers        enable row level security;
alter table public.quiz_keys               enable row level security;
alter table public.quiz_attempts           enable row level security;
alter table public.feedback                enable row level security;
alter table public.class_list              enable row level security;
alter table public.evaluations             enable row level security;
alter table public.approvals               enable row level security;
alter table public.wiki_terms              enable row level security;
alter table public.wiki_revisions          enable row level security;
alter table public.wiki_quotes             enable row level security;
alter table public.drive_grants            enable row level security;

-- Courses: any signed-in person can see a course exists (to request to join);
-- only the lead renames it.
create policy courses_read on public.courses for select to authenticated using (true);
create policy courses_rename on public.courses for update to authenticated
  using (public.is_lead(id)) with check (public.is_lead(id));

-- Profiles: yourself, and people who share a course with you.
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or public.shares_course_with(id));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- Members: you see your own row; members see approved classmates; staff see
-- everyone including pending requests. Only the lead approves, declines,
-- changes roles or removes people. You may leave a course yourself.
create policy members_read on public.course_members for select to authenticated
  using (user_id = auth.uid()
         or (status = 'approved' and public.is_member(course_id))
         or public.is_staff(course_id));
create policy members_lead_insert on public.course_members for insert to authenticated
  with check (public.is_lead(course_id));
create policy members_lead_update on public.course_members for update to authenticated
  using (public.is_lead(course_id)) with check (public.is_lead(course_id));
create policy members_delete on public.course_members for delete to authenticated
  using (public.is_lead(course_id) or user_id = auth.uid());

create policy invitations_lead on public.invitations for all to authenticated
  using (public.is_lead(course_id)) with check (public.is_lead(course_id));

-- Content: members read, staff write.
create policy content_read on public.course_content for select to authenticated
  using (public.is_member(course_id));
create policy content_write on public.course_content for all to authenticated
  using (public.is_staff(course_id)) with check (public.is_staff(course_id));

create policy texts_read on public.reading_texts for select to authenticated
  using (public.is_member(course_id));
create policy texts_write on public.reading_texts for all to authenticated
  using (public.is_staff(course_id)) with check (public.is_staff(course_id));

create policy corrections_read on public.corrections for select to authenticated
  using (public.is_member(course_id));
create policy corrections_write on public.corrections for all to authenticated
  using (public.is_staff(course_id)) with check (public.is_staff(course_id));

-- Annotation sets.
create policy sets_read on public.annotation_sets for select to authenticated
  using (public.can_see_set(id));
create policy sets_insert on public.annotation_sets for insert to authenticated
  with check (owner_id = auth.uid() and public.can_contribute(course_id)
              and (not is_facilitator_set or public.is_staff(course_id)));
create policy sets_update on public.annotation_sets for update to authenticated
  using (public.can_write_set(id))
  with check (public.can_contribute(course_id)
              and (not is_facilitator_set or public.is_staff(course_id)));
create policy sets_delete on public.annotation_sets for delete to authenticated
  using (public.can_write_set(id));

create policy set_shares_read on public.annotation_set_shares for select to authenticated
  using (public.can_see_set(set_id));
create policy set_shares_owner on public.annotation_set_shares for insert to authenticated
  with check (exists (select 1 from public.annotation_sets a
                      where a.id = set_id and a.owner_id = auth.uid()
                        and public.can_contribute(a.course_id)));
create policy set_shares_owner_delete on public.annotation_set_shares for delete to authenticated
  using (exists (select 1 from public.annotation_sets a
                 where a.id = set_id and a.owner_id = auth.uid()));

-- Annotations follow their set.
create policy anns_read on public.annotations for select to authenticated
  using (public.can_see_set(set_id));
create policy anns_insert on public.annotations for insert to authenticated
  with check (author_id = auth.uid() and public.can_write_set(set_id)
              and course_id = (select a.course_id from public.annotation_sets a where a.id = set_id));
create policy anns_update on public.annotations for update to authenticated
  using (public.can_write_set(set_id) and author_id = auth.uid())
  with check (public.can_write_set(set_id) and author_id = auth.uid());
create policy anns_delete on public.annotations for delete to authenticated
  using (public.can_write_set(set_id));

-- Questions for facilitators: the asker and staff.
create policy questions_read on public.reader_questions for select to authenticated
  using (author_id = auth.uid() or public.is_staff(course_id));
create policy questions_insert on public.reader_questions for insert to authenticated
  with check (author_id = auth.uid() and public.my_role(course_id) = 'participant');
create policy questions_update on public.reader_questions for update to authenticated
  using (author_id = auth.uid() or public.is_staff(course_id))
  with check (author_id = auth.uid() or public.is_staff(course_id));

create policy replies_read on public.reader_question_replies for select to authenticated
  using (exists (select 1 from public.reader_questions q where q.id = question_id
                 and (q.author_id = auth.uid() or public.is_staff(q.course_id))));
create policy replies_insert on public.reader_question_replies for insert to authenticated
  with check (author_id = auth.uid() and exists (
    select 1 from public.reader_questions q where q.id = question_id
      and (q.author_id = auth.uid() or public.is_staff(q.course_id))));

-- Slide notes.
create policy notes_read on public.slide_notes for select to authenticated
  using (public.can_see_slide_note(id));
create policy notes_insert on public.slide_notes for insert to authenticated
  with check (owner_id = auth.uid() and public.can_contribute(course_id));
create policy notes_update on public.slide_notes for update to authenticated
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy notes_delete on public.slide_notes for delete to authenticated
  using (owner_id = auth.uid());

create policy note_shares_read on public.slide_note_shares for select to authenticated
  using (public.can_see_slide_note(note_id));
create policy note_shares_owner on public.slide_note_shares for insert to authenticated
  with check (exists (select 1 from public.slide_notes n
                      where n.id = note_id and n.owner_id = auth.uid()));
create policy note_shares_owner_delete on public.slide_note_shares for delete to authenticated
  using (exists (select 1 from public.slide_notes n
                 where n.id = note_id and n.owner_id = auth.uid()));

-- Reading progress: your own; staff can read the class's.
create policy progress_read on public.reading_progress for select to authenticated
  using (user_id = auth.uid() or public.is_staff(course_id));
create policy progress_write on public.reading_progress for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.is_member(course_id));

-- Practice answers: your own plus staff. Visitors can try problems but nothing
-- is saved for review.
create policy practice_read on public.practice_answers for select to authenticated
  using (user_id = auth.uid() or public.is_staff(course_id));
create policy practice_insert on public.practice_answers for insert to authenticated
  with check (user_id = auth.uid() and public.can_contribute(course_id));
create policy practice_delete on public.practice_answers for delete to authenticated
  using (user_id = auth.uid());

-- Quiz keys: staff only.
create policy quiz_keys_staff on public.quiz_keys for all to authenticated
  using (public.is_staff(course_id)) with check (public.is_staff(course_id));

-- Quiz attempts: start only while the quiz is open (staff can always try it).
create policy attempts_read on public.quiz_attempts for select to authenticated
  using (user_id = auth.uid() or public.is_staff(course_id));
create policy attempts_insert on public.quiz_attempts for insert to authenticated
  with check (user_id = auth.uid() and public.can_contribute(course_id)
              and (public.quiz_is_open(course_id, week_key) or public.is_staff(course_id)));
create policy attempts_update on public.quiz_attempts for update to authenticated
  using (user_id = auth.uid() and submitted_at is null)
  with check (user_id = auth.uid());

-- Feedback: staff write; the participant whose work it is can read it.
create policy feedback_read on public.feedback for select to authenticated
  using (public.is_staff(course_id) or public.feedback_target_owner(target_kind, target_id) = auth.uid());
create policy feedback_insert on public.feedback for insert to authenticated
  with check (author_id = auth.uid() and public.is_staff(course_id));
create policy feedback_update on public.feedback for update to authenticated
  using (author_id = auth.uid() and public.is_staff(course_id))
  with check (author_id = auth.uid() and public.is_staff(course_id));
create policy feedback_delete on public.feedback for delete to authenticated
  using (public.is_staff(course_id));

-- Class List and Evaluations: staff only.
create policy class_list_staff on public.class_list for all to authenticated
  using (public.is_staff(course_id)) with check (public.is_staff(course_id));

create policy evals_read on public.evaluations for select to authenticated
  using (public.is_staff(course_id));
create policy evals_insert on public.evaluations for insert to authenticated
  with check (author_id = auth.uid() and public.is_staff(course_id));
create policy evals_update on public.evaluations for update to authenticated
  using (author_id = auth.uid() and public.is_staff(course_id))
  with check (author_id = auth.uid() and public.is_staff(course_id));
create policy evals_delete on public.evaluations for delete to authenticated
  using (public.is_staff(course_id));

-- Approvals: staff see them; facilitators submit and may withdraw their own;
-- only the lead decides.
create policy approvals_read on public.approvals for select to authenticated
  using (public.is_staff(course_id));
create policy approvals_insert on public.approvals for insert to authenticated
  with check (requested_by = auth.uid() and public.is_staff(course_id) and status = 'waiting');
create policy approvals_decide on public.approvals for update to authenticated
  using (public.is_lead(course_id)
         or (requested_by = auth.uid() and status = 'waiting'))
  with check (public.is_lead(course_id)
              or (requested_by = auth.uid() and status = 'withdrawn'));

-- Wiki.
create policy terms_read on public.wiki_terms for select to authenticated
  using (public.can_see_term(id));
create policy terms_insert on public.wiki_terms for insert to authenticated
  with check (requested_by = auth.uid() and public.can_contribute(course_id)
              and (status = 'requested' or (status = 'approved' and public.is_staff(course_id))));
create policy terms_staff_update on public.wiki_terms for update to authenticated
  using (public.is_staff(course_id) or (requested_by = auth.uid() and status = 'requested'))
  with check (public.is_staff(course_id) or (requested_by = auth.uid() and status = 'withdrawn'));
create policy terms_lead_delete on public.wiki_terms for delete to authenticated
  using (public.is_lead(course_id));

create policy revisions_read on public.wiki_revisions for select to authenticated
  using (public.can_see_term(term_id));
create policy revisions_insert on public.wiki_revisions for insert to authenticated
  with check (author_id = auth.uid() and exists (
    select 1 from public.wiki_terms w where w.id = term_id and public.can_contribute(w.course_id)
      and (w.status = 'approved' or (w.status = 'requested' and w.requested_by = auth.uid()))));

create policy quotes_own on public.wiki_quotes for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.can_contribute(course_id));

-- drive_grants: no policies, so only the server (service role) can use it.

------------------------------------------------------------------------------
-- Privileges: signed-in users go through the policies above; anonymous
-- visitors to the site get nothing.
------------------------------------------------------------------------------
revoke all on all tables in schema public from anon;
revoke all on all functions in schema public from anon, public;
grant usage on schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
revoke all on public.drive_grants from authenticated;
grant execute on function
  public.my_role(uuid), public.is_member(uuid), public.is_staff(uuid), public.is_lead(uuid),
  public.can_contribute(uuid), public.join_course(text), public.course_roster(uuid),
  public.submit_quiz(uuid), public.quiz_is_open(uuid, text)
  to authenticated;
-- Helpers used inside policies must also be executable by the signed-in role.
grant execute on function
  public.shares_course_with(uuid), public.can_see_set(uuid), public.can_write_set(uuid),
  public.can_see_slide_note(uuid), public.feedback_target_owner(text, uuid),
  public.can_see_term(uuid), public.touch_updated_at(), public.guard_quiz_attempt()
  to authenticated;
