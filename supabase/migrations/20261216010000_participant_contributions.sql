-- Participants' contributions, saved where the people who need them can see them.
--
-- Until now two kinds of participant work never reached anyone else:
--
-- 1. The Wiki was one shared document (course_content 'pup-proto-wiki') that
--    only staff could write, so participants' term requests, page edits and
--    quotations were never saved at all.
-- 2. Practice discussion answers and quiz written answers were saved only in
--    the participant's own user_state, which nobody else can read, so they
--    never reached the facilitators' Grading page, and grades and comments
--    never came back.
--
-- This adds:
--
--   wiki_pages        one row per wiki term (the app's term object, with its
--                     whole edit history). Every member reads approved and
--                     deleted pages; requesters and staff also see requests.
--                     Participants request terms and add new versions to
--                     approved pages; only staff approve, decline, rename,
--                     delete or restore; only the Course Lead deletes for good.
--   week_submissions  one row per submitted answer set (practice or quiz).
--                     Its author and staff read it; staff may change only the
--                     grading fields (status, points, comments).
--
-- Each person's wiki quotations ("Your Quotations") are personal and move to
-- their own user_state (key 'pup-wiki-quotes'). Each version of a page keeps
-- its own copy of the quotes it cites, so others never need the originals.
--
-- Who did what is set here, not by the page.

------------------------------------------------------------------------------
-- Wiki pages
------------------------------------------------------------------------------
create table public.wiki_pages (
  course_id   uuid not null references public.courses (id) on delete cascade,
  id          text not null,                          -- the app's term id
  data        jsonb not null,                         -- the app's term object
  status      text generated always as (data ->> 'st') stored,
  created_by  uuid default auth.uid() references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid() references public.profiles (id) on delete set null,
  updated_at  timestamptz not null default now(),
  primary key (course_id, id),
  check (jsonb_typeof(data) = 'object' and jsonb_typeof(data -> 'revs') = 'array'),
  check (octet_length(data::text) <= 2000000)
);

-- Adds the versions in `incoming` that `existing` doesn't have yet, so two
-- people saving at once both keep their version. A version is known by when
-- it was saved and who saved it. New versions are stamped with the signed-in
-- person (uid); for participants, `as_participant` also sets the author shown
-- on the page and keeps the page's current title (only staff rename).
create or replace function public.wiki_merge_revs(existing jsonb, incoming jsonb, keep_title text, as_participant boolean)
returns jsonb
language plpgsql stable set search_path = public as $$
declare
  out_revs jsonb := coalesce(existing, '[]'::jsonb);
  seen text[];
  r jsonb;
begin
  select coalesce(array_agg((e ->> 'at') || '|' || coalesce(e ->> 'by', '')), '{}') into seen
    from jsonb_array_elements(out_revs) e;
  for r in select * from jsonb_array_elements(coalesce(incoming, '[]'::jsonb)) loop
    if jsonb_typeof(r) <> 'object' then continue; end if;
    if as_participant then
      r := r || jsonb_build_object('by', 'participant');
      if keep_title is not null then r := r || jsonb_build_object('title', keep_title); end if;
    end if;
    if ((r ->> 'at') || '|' || coalesce(r ->> 'by', '')) = any (seen) then continue; end if;
    if auth.uid() is not null then r := r || jsonb_build_object('uid', auth.uid()); end if;
    out_revs := out_revs || jsonb_build_array(r);
    seen := seen || ((r ->> 'at') || '|' || coalesce(r ->> 'by', ''));
  end loop;
  -- Oldest first, as the app expects (its current version is the last one).
  select coalesce(jsonb_agg(e order by coalesce((e ->> 'at')::numeric, 0), i), '[]'::jsonb) into out_revs
    from jsonb_array_elements(out_revs) with ordinality as x(e, i);
  return out_revs;
end $$;

create or replace function public.guard_wiki_page() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  staff boolean;
  cur_title text;
  d jsonb;
begin
  -- The server (service role) and migrations are trusted as they are.
  if auth.uid() is null then
    return new;
  end if;
  staff := public.is_staff(coalesce(new.course_id, old.course_id));
  new.updated_by := auth.uid();
  new.updated_at := now();

  if tg_op = 'INSERT' then
    new.created_by := auth.uid();
    new.created_at := now();
    new.data := new.data || jsonb_build_object('id', new.id);
    if staff then
      new.data := new.data || jsonb_build_object('revs', public.wiki_merge_revs('[]', new.data -> 'revs', null, false));
    else
      -- A participant's new term is a request for the facilitators to review.
      new.data := (new.data - 'apBy' - 'apAt' - 'dec' - 'del' - 'restored')
        || jsonb_build_object('st', 'pending', 'by', 'participant',
                              'revs', public.wiki_merge_revs('[]', new.data -> 'revs', null, true));
    end if;
    return new;
  end if;

  -- UPDATE
  new.course_id := old.course_id;
  new.id := old.id;
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  if staff then
    new.data := (new.data || jsonb_build_object('id', old.id))
      || jsonb_build_object('revs', public.wiki_merge_revs(old.data -> 'revs', new.data -> 'revs', null, false));
    return new;
  end if;

  cur_title := (old.data -> 'revs' -> -1) ->> 'title';
  if old.status = 'approved' then
    -- Participants add versions to an approved page; nothing else changes.
    d := old.data || jsonb_build_object('revs',
      public.wiki_merge_revs(old.data -> 'revs', new.data -> 'revs', cur_title, true));
  elsif old.status = 'pending' and old.created_by = auth.uid() then
    -- The requester may withdraw their request (or add to its text).
    d := old.data || jsonb_build_object('revs',
      public.wiki_merge_revs(old.data -> 'revs', new.data -> 'revs', cur_title, true));
    if new.data ->> 'st' = 'withdrawn' then
      d := d || jsonb_build_object('st', 'withdrawn');
    end if;
  else
    raise exception 'Only facilitators can change this wiki page' using errcode = '42501';
  end if;
  new.data := d;
  return new;
end $$;
create trigger wiki_pages_guard before insert or update on public.wiki_pages
  for each row execute function public.guard_wiki_page();

alter table public.wiki_pages enable row level security;

create policy wiki_pages_read on public.wiki_pages for select to authenticated
  using (public.is_member(course_id) and (
    status in ('approved', 'deleted') or created_by = auth.uid() or public.is_staff(course_id)));
create policy wiki_pages_add on public.wiki_pages for insert to authenticated
  with check (public.can_contribute(course_id));
create policy wiki_pages_change on public.wiki_pages for update to authenticated
  using (public.is_staff(course_id) or (public.can_contribute(course_id) and (
    status = 'approved' or (status = 'pending' and created_by = auth.uid()))))
  with check (public.is_member(course_id));
create policy wiki_pages_remove on public.wiki_pages for delete to authenticated
  using (public.is_lead(course_id));

grant select, insert, update, delete on public.wiki_pages to authenticated;
grant select, insert, update, delete on public.wiki_pages to service_role;
revoke all on public.wiki_pages from anon;

-- Move the shared Wiki document into the new table: its pages to wiki_pages,
-- its quotations to the user_state of the staff member who made them. The old
-- document is kept, renamed, in case anything needs checking.
insert into public.wiki_pages (course_id, id, data)
select c.course_id, t ->> 'id', t
from public.course_content c, jsonb_array_elements(c.data -> 'terms') t
where c.key = 'pup-proto-wiki' and jsonb_typeof(c.data -> 'terms') = 'array'
  and jsonb_typeof(t) = 'object' and t ? 'id' and jsonb_typeof(t -> 'revs') = 'array'
on conflict do nothing;

insert into public.user_state (course_id, user_id, key, data)
select c.course_id, m.user_id, 'pup-wiki-quotes', jsonb_agg(q)
from public.course_content c
cross join lateral jsonb_array_elements(case when jsonb_typeof(c.data -> 'quotes') = 'array' then c.data -> 'quotes' else '[]' end) q
join public.course_members m on m.course_id = c.course_id and m.status = 'approved'
join public.profiles p on p.id = m.user_id
where c.key = 'pup-proto-wiki'
  and q ->> 'by' = coalesce(nullif(m.tag, ''), nullif(regexp_replace(coalesce(p.display_name, ''), '\s+', '', 'g'), ''), 'Staff')
group by c.course_id, m.user_id
on conflict (course_id, user_id, key) do nothing;

update public.course_content set key = 'pup-proto-wiki-before-pages'
where key = 'pup-proto-wiki'
  and not exists (select 1 from public.course_content o
                  where o.course_id = course_content.course_id and o.key = 'pup-proto-wiki-before-pages');

------------------------------------------------------------------------------
-- Practice and quiz answers sent for grading
------------------------------------------------------------------------------
create table public.week_submissions (
  course_id     uuid not null references public.courses (id) on delete cascade,
  user_id       uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  week_key      text not null,                       -- the week's storage key in the app
  kind          text not null check (kind in ('practice', 'quiz')),
  item_id       text not null,                       -- the app's id for the submission
  user_name     text not null default '',
  data          jsonb not null,                      -- the app's submission object
  submitted_at  timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  graded_by     uuid references public.profiles (id) on delete set null,
  primary key (course_id, user_id, week_key, kind, item_id),
  check (jsonb_typeof(data) = 'object'),
  check (octet_length(data::text) <= 500000)
);
create index week_submissions_course on public.week_submissions (course_id, week_key);

-- The grading part of an answer: what staff may change.
create or replace function public.grading_of(a jsonb) returns jsonb
language sql immutable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'status', a -> 'status', 'pts', a -> 'pts', 'ptsBy', a -> 'ptsBy', 'comments', a -> 'comments'))
$$;

create or replace function public.guard_week_submission() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  answers jsonb;
begin
  if auth.uid() is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.user_id := auth.uid();
    new.submitted_at := now();
    new.updated_at := now();
    new.graded_by := null;
    select coalesce(nullif(btrim(l.name), ''), nullif(p.display_name, ''), 'A participant') into new.user_name
      from public.profiles p
      left join public.class_list l on l.course_id = new.course_id and l.user_id = p.id
      where p.id = auth.uid()
      limit 1;
    new.data := (new.data - 'comment' - '_from' - '_id')
      || jsonb_build_object('id', new.item_id, 'who', 'You', 'comments', '[]'::jsonb);
    if new.kind = 'practice' then
      new.data := new.data || jsonb_build_object('status', 'Submitted');
    elsif jsonb_typeof(new.data -> 'answers') = 'array' then
      -- Nobody grades their own quiz.
      select coalesce(jsonb_agg((a - 'pts' - 'ptsBy' - 'comment') || jsonb_build_object('pts', null, 'comments', '[]'::jsonb) order by i), '[]')
        into answers from jsonb_array_elements(new.data -> 'answers') with ordinality as x(a, i);
      new.data := new.data || jsonb_build_object('answers', answers);
    end if;
    return new;
  end if;

  -- UPDATE (staff only, by policy): only the grading fields change.
  new.course_id := old.course_id;
  new.user_id := old.user_id;
  new.week_key := old.week_key;
  new.kind := old.kind;
  new.item_id := old.item_id;
  new.user_name := old.user_name;
  new.submitted_at := old.submitted_at;
  new.updated_at := now();
  new.graded_by := auth.uid();
  if old.kind = 'practice' then
    new.data := old.data || public.grading_of(new.data);
    if coalesce(new.data ->> 'status', '') not in ('Submitted', 'Returned') then
      new.data := new.data || jsonb_build_object('status', old.data -> 'status');
    end if;
  else
    select coalesce(jsonb_agg(o || public.grading_of(coalesce(new.data -> 'answers' -> (i::int - 1), '{}')) order by i), '[]')
      into answers from jsonb_array_elements(coalesce(old.data -> 'answers', '[]')) with ordinality as x(o, i);
    new.data := old.data || jsonb_build_object('answers', answers);
  end if;
  return new;
end $$;
create trigger week_submissions_guard before insert or update on public.week_submissions
  for each row execute function public.guard_week_submission();

alter table public.week_submissions enable row level security;

create policy week_sub_read on public.week_submissions for select to authenticated
  using ((user_id = auth.uid() and public.is_member(course_id)) or public.is_staff(course_id));
create policy week_sub_send on public.week_submissions for insert to authenticated
  with check (user_id = auth.uid() and public.can_contribute(course_id));
create policy week_sub_grade on public.week_submissions for update to authenticated
  using (public.is_staff(course_id))
  with check (public.is_staff(course_id));

grant select, insert, update on public.week_submissions to authenticated;
grant select, insert, update, delete on public.week_submissions to service_role;
revoke all on public.week_submissions from anon;
