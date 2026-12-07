-- Profile page: each person edits their own Class List details.
--
-- The Class List (public.class_list) stays staff-only for everyone else's rows.
-- These rules add that a signed-in member can read, add and change the one row
-- that is linked to their own account (user_id = auth.uid()), so the profile
-- page can save their name, pronouns, phone, access needs and dietary
-- restrictions. Classmates still see none of it.

alter table public.class_list add column pronouns text;

-- One linked row per person per course. Rows typed in by staff for people
-- without an account keep user_id null, and any number of those are allowed.
alter table public.class_list
  add constraint class_list_one_row_per_user unique (course_id, user_id);

-- A linked row always shows the email the person signs in with, so nobody can
-- put someone else's address on their own row.
create or replace function public.class_list_account_email() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.user_id is not null then
    new.email := coalesce((select email::text from auth.users where id = new.user_id), new.email);
  end if;
  return new;
end $$;
create trigger class_list_account_email before insert or update on public.class_list
  for each row execute function public.class_list_account_email();

-- When a participant is approved, they get a Class List row with their name and
-- email, so staff see them even before they open their profile page.
create or replace function public.class_list_on_approval() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'approved' and new.role = 'participant' then
    insert into public.class_list (course_id, user_id, name)
    select new.course_id, new.user_id, coalesce(nullif(p.display_name, ''), 'New participant')
    from public.profiles p where p.id = new.user_id
    on conflict (course_id, user_id) do nothing;
  end if;
  return new;
end $$;
create trigger class_list_on_approval after insert or update of status, role on public.course_members
  for each row execute function public.class_list_on_approval();

-- Participants already approved before this change.
insert into public.class_list (course_id, user_id, name)
select m.course_id, m.user_id, coalesce(nullif(p.display_name, ''), 'New participant')
from public.course_members m join public.profiles p on p.id = m.user_id
where m.status = 'approved' and m.role = 'participant'
on conflict (course_id, user_id) do nothing;

-- Your own row only.
create policy class_list_own_read on public.class_list for select to authenticated
  using (user_id = auth.uid());
create policy class_list_own_insert on public.class_list for insert to authenticated
  with check (user_id = auth.uid() and public.is_member(course_id));
create policy class_list_own_update on public.class_list for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.is_member(course_id));

grant execute on function public.class_list_account_email(), public.class_list_on_approval() to authenticated;
