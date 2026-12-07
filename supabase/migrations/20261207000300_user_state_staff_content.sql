-- Storage used while the prototype's screens are moved onto the dedicated
-- tables one feature at a time.
--
-- user_state:    a person's own saved work and settings (only they can see it).
-- staff_content: staff-only working data (e.g. the people pane), facilitators
--                and the Course Lead only.

create table public.user_state (
  course_id   uuid not null references public.courses (id) on delete cascade,
  user_id     uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  key         text not null,
  data        jsonb not null,
  updated_at  timestamptz not null default now(),
  primary key (course_id, user_id, key)
);
create trigger user_state_touch before update on public.user_state
  for each row execute function public.touch_updated_at();
alter table public.user_state enable row level security;
create policy user_state_own on public.user_state for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.is_member(course_id));

create table public.staff_content (
  course_id   uuid not null references public.courses (id) on delete cascade,
  key         text not null,
  data        jsonb not null,
  updated_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid() references public.profiles (id),
  primary key (course_id, key)
);
create trigger staff_content_touch before update on public.staff_content
  for each row execute function public.touch_updated_at();
alter table public.staff_content enable row level security;
create policy staff_content_staff on public.staff_content for all to authenticated
  using (public.is_staff(course_id)) with check (public.is_staff(course_id));

grant select, insert, update, delete on public.user_state, public.staff_content to authenticated;
revoke all on public.user_state, public.staff_content from anon;
