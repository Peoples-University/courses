-- Lab submissions: a participant's finished copy of a week's Lab (a Jupyter
-- notebook) sent for grading.
--
-- The "google" edge function writes these rows (as the service role) when a
-- participant submits: it puts a copy of the notebook in the course's Drive
-- "Submissions" folder and records it here. One row per person per Lab;
-- submitting again replaces the copy and sets the row back to "submitted".
-- The participant reads their own row (to see feedback); staff read every row
-- in the course and may change only the grading fields.

create table public.lab_submissions (
  course_id      uuid not null references public.courses (id) on delete cascade,
  module_id      text not null,                 -- the Lab module's id in the week's module list
  user_id        uuid not null references public.profiles (id) on delete cascade,
  week_key       text not null,
  lab_title      text not null default '',
  user_name      text not null default '',
  notebook       jsonb not null,                -- the submitted .ipynb
  drive_file_id  text,                          -- its copy in the Submissions folder
  submitted_at   timestamptz not null default now(),
  status         text not null default 'submitted' check (status in ('submitted', 'returned')),
  points         numeric,
  max_points     numeric,
  graded_by      text,                          -- facilitator tag
  comments       jsonb not null default '[]'::jsonb,   -- [{"id","by","text","at"}]
  updated_at     timestamptz not null default now(),
  primary key (course_id, module_id, user_id)
);
create index lab_submissions_course on public.lab_submissions (course_id, status);

-- Signed-in staff may change only how a submission is graded.
create or replace function public.guard_lab_submission() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  new.course_id := old.course_id;
  new.module_id := old.module_id;
  new.user_id := old.user_id;
  new.week_key := old.week_key;
  new.lab_title := old.lab_title;
  new.user_name := old.user_name;
  new.notebook := old.notebook;
  new.drive_file_id := old.drive_file_id;
  new.submitted_at := old.submitted_at;
  return new;
end $$;
create trigger lab_submissions_guard before update on public.lab_submissions
  for each row execute function public.guard_lab_submission();

alter table public.lab_submissions enable row level security;

create policy lab_sub_read on public.lab_submissions for select to authenticated
  using (user_id = auth.uid() or public.is_staff(course_id));
create policy lab_sub_grade on public.lab_submissions for update to authenticated
  using (public.is_staff(course_id))
  with check (public.is_staff(course_id));

grant select, update on public.lab_submissions to authenticated;
grant select, insert, update, delete on public.lab_submissions to service_role;
