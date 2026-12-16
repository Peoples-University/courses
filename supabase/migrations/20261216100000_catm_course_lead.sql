-- Make the People's University account the Course Lead of CATM (user asked,
-- 2026-12-16). The previous lead stays on the course as a Facilitator.
--
-- If that account has signed in before, it becomes the lead now. If not, its
-- invitation makes it the lead the first time it signs in.
do $$
declare
  lead_email constant text := 'peoplesuniversity@sfpirg.ca';
  c     uuid;
  n     int;
  u     uuid;
  t     text;
  names text;
begin
  select count(*) into n from public.courses
  where lower(slug) = 'catm' or lower(slug) like 'catm-%' or upper(btrim(title)) = 'CATM';
  select string_agg(slug || ' (' || title || ')', ', ') into names from public.courses;
  if n = 0 then
    -- A fresh database (local tests, CI) has no CATM course: nothing to do.
    raise notice 'No CATM course, so no Course Lead change. Courses: %', names;
    return;
  elsif n > 1 then
    raise exception 'Expected one CATM course, found %. Courses: %', n, names;
  end if;
  select id into c from public.courses
  where lower(slug) = 'catm' or lower(slug) like 'catm-%' or upper(btrim(title)) = 'CATM';

  select id into u from auth.users where lower(email) = lead_email;

  -- The current lead (anyone else) becomes a Facilitator, and so does any
  -- other lead invitation, so a later sign-in can't make a second lead.
  update public.course_members set role = 'facilitator'
  where course_id = c and role = 'lead' and user_id is distinct from u;
  update public.invitations set role = 'facilitator'
  where course_id = c and role = 'lead' and email <> lead_email;

  insert into public.invitations (course_id, email, role)
  values (c, lead_email, 'lead')
  on conflict (course_id, email) do update set role = 'lead';

  if u is not null then
    -- Reuse the account's facilitator tag from another course when it is free here.
    select m.tag into t from public.course_members m
    where m.user_id = u and m.tag is not null
      and not exists (select 1 from public.course_members x
                      where x.course_id = c and x.user_id <> u and lower(x.tag) = lower(m.tag))
    limit 1;

    insert into public.course_members (course_id, user_id, role, status, tag, decided_at)
    values (c, u, 'lead', 'approved', t, now())
    on conflict (course_id, user_id) do update
      set role = 'lead', status = 'approved', decided_at = now(),
          tag = coalesce(public.course_members.tag, excluded.tag);
    update public.invitations set accepted_at = coalesce(accepted_at, now())
    where course_id = c and email = lead_email;
  end if;
end $$;
