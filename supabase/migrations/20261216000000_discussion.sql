-- Discussion board (General → Discussion): topics and replies that everyone
-- in a course can read and write, participants, facilitators and the Course
-- Lead alike.
--
-- A topic is a row with no parent_id and a title. A reply has a parent_id (the
-- post it answers) and the topic_id of the topic it belongs to, worked out
-- here from the parent so the page can't put a reply in the wrong place.
--
-- The body is plain text with light markup (the app renders it). refs keeps a
-- copy of what the post points at: reading quotations, video moments and
-- slides, so a post still reads right after a reading or deck changes.
--
-- Who did what is set here, not by the page: the author is the signed-in
-- person, and their name, role and facilitator tag come from the class list.
-- People edit and remove their own posts. Facilitators and the Course Lead can
-- also remove anyone's post and pin topics. A removed post keeps its place in
-- the thread (so replies to it still make sense) but loses its text.

create table public.discussion_posts (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid not null references public.courses (id) on delete cascade,
  topic_id     uuid references public.discussion_posts (id) on delete cascade,
  parent_id    uuid references public.discussion_posts (id) on delete cascade,
  user_id      uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  author_name  text not null default '',
  author_role  text not null default 'participant',
  author_tag   text,
  week_key     text,                                -- topics only: the week it's about (null = general)
  title        text not null default '',            -- topics only
  body         text not null default '' check (length(body) <= 20000),
  refs         jsonb not null default '{}'::jsonb,
  pinned       boolean not null default false,
  created_at   timestamptz not null default now(),
  edited_at    timestamptz,
  removed_at   timestamptz,
  removed_by   text,                                -- 'author' or 'staff'
  check (length(title) <= 300),
  check ((parent_id is null) = (topic_id is null))
);
create index discussion_posts_course on public.discussion_posts (course_id, created_at);
create index discussion_posts_topic on public.discussion_posts (topic_id);

create or replace function public.guard_discussion_post() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  staff boolean;
  par public.discussion_posts;
begin
  -- The server (service role) and migrations are trusted as they are.
  if auth.uid() is null then
    return new;
  end if;
  staff := public.is_staff(coalesce(new.course_id, old.course_id));

  if tg_op = 'INSERT' then
    new.user_id := auth.uid();
    new.created_at := now();
    new.edited_at := null;
    new.removed_at := null;
    new.removed_by := null;
    select coalesce(nullif(p.display_name, ''), 'Someone') into new.author_name
      from public.profiles p where p.id = auth.uid();
    select m.role::text, m.tag into new.author_role, new.author_tag
      from public.course_members m
      where m.course_id = new.course_id and m.user_id = auth.uid() and m.status = 'approved';
    if not staff then new.pinned := false; end if;
    if new.parent_id is not null then
      select * into par from public.discussion_posts where id = new.parent_id;
      if par.id is null or par.course_id <> new.course_id then
        raise exception 'That post is not in this course' using errcode = '42501';
      end if;
      new.topic_id := coalesce(par.topic_id, par.id);
      new.title := '';
      new.week_key := null;
      new.pinned := false;
    else
      new.topic_id := null;
      new.title := btrim(new.title);
      if new.title = '' then
        raise exception 'A new topic needs a title' using errcode = '23514';
      end if;
    end if;
    if btrim(new.body) = '' then
      raise exception 'A post needs some text' using errcode = '23514';
    end if;
    return new;
  end if;

  -- UPDATE: where a post sits and who wrote it never change.
  new.id := old.id;
  new.course_id := old.course_id;
  new.topic_id := old.topic_id;
  new.parent_id := old.parent_id;
  new.user_id := old.user_id;
  new.author_name := old.author_name;
  new.author_role := old.author_role;
  new.author_tag := old.author_tag;
  new.created_at := old.created_at;
  if not staff or old.parent_id is not null then new.pinned := old.pinned; end if;

  if old.removed_at is not null then
    -- A removed post stays removed and empty (staff may still unpin it).
    new.title := old.title; new.body := old.body; new.refs := old.refs; new.week_key := old.week_key;
    new.edited_at := old.edited_at; new.removed_at := old.removed_at; new.removed_by := old.removed_by;
    return new;
  end if;

  if new.removed_at is not null then
    if old.user_id <> auth.uid() and not staff then
      raise exception 'Only the author or a facilitator can remove this post' using errcode = '42501';
    end if;
    new.removed_at := now();
    new.removed_by := case when old.user_id = auth.uid() then 'author' else 'staff' end;
    new.body := '';
    new.refs := '{}'::jsonb;
    new.edited_at := old.edited_at;
    if old.parent_id is null then new.title := old.title; else new.title := ''; end if;
    return new;
  end if;
  new.removed_by := null;

  if new.body is distinct from old.body or new.title is distinct from old.title
     or new.refs is distinct from old.refs or new.week_key is distinct from old.week_key then
    if old.user_id <> auth.uid() then
      raise exception 'Only the author can edit this post' using errcode = '42501';
    end if;
    if old.parent_id is not null then new.title := ''; new.week_key := null;
    else
      new.title := btrim(new.title);
      if new.title = '' then raise exception 'A topic needs a title' using errcode = '23514'; end if;
    end if;
    if btrim(new.body) = '' then raise exception 'A post needs some text' using errcode = '23514'; end if;
    new.edited_at := now();
  else
    new.edited_at := old.edited_at;
  end if;
  return new;
end $$;

create trigger discussion_posts_guard before insert or update on public.discussion_posts
  for each row execute function public.guard_discussion_post();

alter table public.discussion_posts enable row level security;

create policy disc_read on public.discussion_posts for select to authenticated
  using (public.is_member(course_id));
create policy disc_post on public.discussion_posts for insert to authenticated
  with check (public.is_member(course_id) and user_id = auth.uid());
-- Authors change their own posts; staff may update any post in their course,
-- but the trigger above lets them only remove it or pin a topic.
create policy disc_change on public.discussion_posts for update to authenticated
  using (user_id = auth.uid() or public.is_staff(course_id))
  with check (public.is_member(course_id));

grant select, insert, update on public.discussion_posts to authenticated;
grant select, insert, update, delete on public.discussion_posts to service_role;

-- New posts reach open pages straight away (Supabase Realtime keeps to the
-- read rule above). Local test databases have no Realtime, so skip it there.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.discussion_posts;
  end if;
end $$;
