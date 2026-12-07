-- More than one course on the site.
--
-- Everything was already stored per course (course_id on every table), so this
-- adds what a new course needs:
--   * site_admins: people who may create courses (by email, so they can be
--     added before they first sign in);
--   * course_settings: each course's Google Drive folders and Course Syllabus
--     Doc, which the "google" edge function reads instead of fixed values;
--   * create_course(): makes a course, invites its Course Lead and starts its
--     weeks blank or as a copy of another course's weeks and readings;
--   * my_courses(): the courses you belong to or have asked to join.

------------------------------------------------------------------------------
-- Site Admins
------------------------------------------------------------------------------
create table public.site_admins (
  email       text primary key check (email = lower(email)),
  added_by    uuid references public.profiles (id) on delete set null,
  added_at    timestamptz not null default now()
);
alter table public.site_admins enable row level security;

insert into public.site_admins (email) values ('peoplesuniversity@sfpirg.ca')
on conflict do nothing;

create or replace function public.is_site_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.site_admins a join auth.users u on lower(u.email) = a.email
    where u.id = auth.uid())
$$;

create or replace function public.my_email() returns text
language sql stable security definer set search_path = public as $$
  select lower(email) from auth.users where id = auth.uid()
$$;
revoke all on function public.is_site_admin(), public.my_email() from public, anon;
grant execute on function public.is_site_admin(), public.my_email() to authenticated;

-- Admins see and manage the admin list; nobody else sees it.
create policy site_admins_read on public.site_admins for select to authenticated
  using (public.is_site_admin());
create policy site_admins_add on public.site_admins for insert to authenticated
  with check (public.is_site_admin());
create policy site_admins_remove on public.site_admins for delete to authenticated
  using (public.is_site_admin() and email <> public.my_email());
grant select, insert, delete on public.site_admins to authenticated;

------------------------------------------------------------------------------
-- Per-course Google settings
------------------------------------------------------------------------------
create table public.course_settings (
  course_id      uuid primary key references public.courses (id) on delete cascade,
  drive_folders  text[] not null default '{}',   -- members may open files inside these
  syllabus_doc   text,                           -- the Course Syllabus Google Doc
  updated_at     timestamptz not null default now()
);
create trigger course_settings_touch before update on public.course_settings
  for each row execute function public.touch_updated_at();
alter table public.course_settings enable row level security;

-- Staff of the course (and Site Admins) read them; the Course Lead or a Site
-- Admin changes them.
create policy course_settings_read on public.course_settings for select to authenticated
  using (public.is_staff(course_id) or public.is_site_admin());
create policy course_settings_insert on public.course_settings for insert to authenticated
  with check (public.is_lead(course_id) or public.is_site_admin());
create policy course_settings_update on public.course_settings for update to authenticated
  using (public.is_lead(course_id) or public.is_site_admin())
  with check (public.is_lead(course_id) or public.is_site_admin());
grant select, insert, update on public.course_settings to authenticated;
grant select on public.course_settings to service_role;

-- Political Economy 101 keeps the folders and Doc it used before.
insert into public.course_settings (course_id, drive_folders, syllabus_doc)
select id, array['1OV_43deqn9jcUiYB_DWxIk20lBZb3lA8', '18oWiBNaVBlHT8R2fjxe6L0cZSVIcWfX9'],
       '1xN0g1jsBZ5LbOV7r5FD6e5pZdSUlGKG9GvFeOuYN8Z0'
from public.courses where slug = 'political-economy-101'
on conflict (course_id) do nothing;

-- A Site Admin may also rename any course.
create policy courses_admin_update on public.courses for update to authenticated
  using (public.is_site_admin()) with check (public.is_site_admin());

------------------------------------------------------------------------------
-- Your courses
------------------------------------------------------------------------------
-- Every course you belong to or asked to join, with your role and status.
-- Site Admins also see every other course (role and status empty).
create or replace function public.my_courses()
returns table (slug text, title text, role public.member_role, status public.member_status, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select c.slug, c.title, m.role, m.status, c.created_at
  from public.courses c
  left join public.course_members m on m.course_id = c.id and m.user_id = auth.uid()
  where auth.uid() is not null
    and ((m.user_id is not null and m.status <> 'removed') or public.is_site_admin())
  order by c.created_at
$$;
revoke all on function public.my_courses() from public, anon;
grant execute on function public.my_courses() to authenticated;

------------------------------------------------------------------------------
-- Creating a course
------------------------------------------------------------------------------
-- Site Admins only. The new course gets:
--   * an invitation for its Course Lead (they join as lead on first sign-in);
--   * its Drive folders and Syllabus Doc;
--   * either `weeks` blank weeks, or a copy of another course's weeks, readings,
--     reading texts, week settings, Facilitator notes and quiz answer keys.
--     Nothing personal is copied: no members, annotations, answers, wiki,
--     class list or evaluations.
create or replace function public.create_course(
  p_title text, p_slug text, p_lead_email text,
  p_drive_folders text[] default '{}', p_syllabus_doc text default null,
  p_weeks int default 12, p_copy_from text default null)
returns text
language plpgsql security definer set search_path = public as $$
declare
  c   uuid;
  src uuid;
  g   jsonb;
begin
  if not public.is_site_admin() then
    raise exception 'Only a Site Admin can create a course';
  end if;
  p_title := btrim(coalesce(p_title, ''));
  p_slug := lower(btrim(coalesce(p_slug, '')));
  p_lead_email := lower(btrim(coalesce(p_lead_email, '')));
  if p_title = '' then raise exception 'The course needs a title'; end if;
  if p_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' then
    raise exception 'The link name can only use lowercase letters, numbers and single hyphens';
  end if;
  if exists (select 1 from public.courses where slug = p_slug) then
    raise exception 'A course already uses the link name "%"', p_slug;
  end if;
  if p_lead_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'The Course Lead needs a valid email address';
  end if;
  if p_copy_from is not null and p_copy_from <> '' then
    select id into src from public.courses where slug = p_copy_from;
    if src is null then raise exception 'No course "%" to copy from', p_copy_from; end if;
  end if;

  insert into public.courses (slug, title) values (p_slug, p_title) returning id into c;
  insert into public.invitations (course_id, email, role, created_by)
  values (c, p_lead_email, 'lead', auth.uid());
  insert into public.course_settings (course_id, drive_folders, syllabus_doc)
  values (c, coalesce(array_remove(p_drive_folders, ''), '{}'), nullif(btrim(coalesce(p_syllabus_doc, '')), ''));

  if src is not null then
    -- Course-wide settings and each week's shared settings (not the cohort's
    -- wiki, slide-deck edits or locks).
    insert into public.course_content (course_id, key, data)
    select c, key, data from public.course_content
    where course_id = src and (key = 'pup-proto-global' or key like 'week:%');
    insert into public.reading_texts (course_id, reading_key, body)
    select c, reading_key, body from public.reading_texts where course_id = src;
    insert into public.quiz_keys (course_id, week_key, data)
    select c, week_key, data from public.quiz_keys where course_id = src;
    -- The copy starts with every week locked except the first, and its own title.
    select data into g from public.course_content where course_id = c and key = 'pup-proto-global';
    g := coalesce(g, '{}'::jsonb);
    if g ? 'sess' then
      g := jsonb_set(g, '{sess}', (select coalesce(jsonb_agg(case when i = 1 then 'open' else 'locked' end order by i), '[]')
                                   from jsonb_array_elements(g -> 'sess') with ordinality as e(v, i)));
    end if;
    g := jsonb_set(g, '{title}', to_jsonb(p_title));
    insert into public.course_content (course_id, key, data) values (c, 'pup-proto-global', g)
    on conflict (course_id, key) do update set data = excluded.data;
  else
    p_weeks := greatest(1, least(coalesce(p_weeks, 12), 52));
    insert into public.course_content (course_id, key, data)
    values (c, 'pup-proto-global', jsonb_build_object(
      'title', p_title,
      'blank', true,
      'weeks', (select jsonb_agg(jsonb_build_object('k', 'w' || i, 'b', null, 't', 'Week ' || i,
                                                    'short', 'Week ' || i, 'lede', '', 'topics', '[]'::jsonb) order by i)
                from generate_series(1, p_weeks) i),
      'sess', (select jsonb_agg(case when i = 1 then 'open' else 'locked' end order by i)
               from generate_series(1, p_weeks) i)));
  end if;
  return p_slug;
end $$;
revoke all on function public.create_course(text, text, text, text[], text, int, text) from public, anon;
grant execute on function public.create_course(text, text, text, text[], text, int, text) to authenticated;
