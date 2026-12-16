-- Annotation sets, questions for the facilitators and slide notes, saved where
-- the people they are shared with can see them.
--
-- These were saved only in their author's own user_state, which nobody else
-- can read. So a set shared with the cohort or the facilitator team, a
-- question asked from the reader, and a slide note shared with chosen people
-- never reached anyone, and the Course Lead could not see participants'
-- annotations as intended.
--
-- shared_items holds one row per annotation set (with its annotations) and per
-- shared slide note:
--
--   audience 'private'  the owner and the Course Lead (who sees every set)
--            'staff'    also the facilitators (sets shared with the facilitator
--                       team, and every "My questions" set)
--            'cohort'   everyone in the course
--            'people'   the chosen recipients (slide notes)
--
-- Only the owner changes who an item is shared with. Others may change only
-- their own part:
--   - in a set shared as "everyone can edit", each person adds, edits and
--     removes their own annotations (each annotation records its author, uid);
--   - in a question set, staff add replies and mark questions answered.
-- Replies are kept when two people save at once.

create table public.shared_items (
  course_id   uuid not null references public.courses (id) on delete cascade,
  owner_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  week_key    text not null,
  kind        text not null check (kind in ('set', 'note')),
  item_id     text not null,
  audience    text not null default 'private' check (audience in ('private', 'staff', 'cohort', 'people')),
  recipients  uuid[] not null default '{}',
  editable    boolean not null default false,
  owner_name  text not null default '',
  data        jsonb not null,
  updated_at  timestamptz not null default now(),
  primary key (course_id, owner_id, week_key, kind, item_id),
  check (jsonb_typeof(data) = 'object'),
  check (octet_length(data::text) <= 2000000)
);
create index shared_items_course on public.shared_items (course_id, week_key);

create or replace function public.can_see_shared(c uuid, owner uuid, aud text, rcpt uuid[]) returns boolean
language sql stable security definer set search_path = public as $$
  select owner = auth.uid() or public.is_lead(c) or (public.is_member(c) and (
    aud = 'cohort' or (aud = 'staff' and public.is_staff(c)) or (aud = 'people' and auth.uid() = any (rcpt))))
$$;

-- Replies to a question, from both copies, each once, oldest first.
create or replace function public.merge_replies(a jsonb, b jsonb) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_agg(r order by coalesce((r ->> 'at')::numeric, 0)), '[]'::jsonb)
  from (
    select distinct on ((r ->> 'at') || '|' || coalesce(r ->> 'by', '')) r
    from jsonb_array_elements(
      (case when jsonb_typeof(a) = 'array' then a else '[]' end) ||
      (case when jsonb_typeof(b) = 'array' then b else '[]' end)) r
    where jsonb_typeof(r) = 'object'
  ) x
$$;

create or replace function public.guard_shared_item() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  old_anns jsonb;
  new_anns jsonb;
  out_anns jsonb := '[]'::jsonb;
  a jsonb;
  o jsonb;
  added boolean;
begin
  if uid is null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.owner_id := uid;
    new.updated_at := now();
    select coalesce(nullif(btrim(l.name), ''), nullif(p.display_name, ''), 'A participant') into new.owner_name
      from public.profiles p
      left join public.class_list l on l.course_id = new.course_id and l.user_id = p.id
      where p.id = uid limit 1;
    if new.kind = 'set' then
      select coalesce(jsonb_agg(case when jsonb_typeof(x) = 'object' then x || jsonb_build_object('uid', uid) else x end), '[]')
        into new_anns from jsonb_array_elements(coalesce(new.data -> 'anns', '[]')) x;
      new.data := new.data || jsonb_build_object('anns', new_anns);
    end if;
    if new.audience <> 'people' then new.recipients := '{}'; end if;
    return new;
  end if;

  -- UPDATE
  new.course_id := old.course_id;
  new.owner_id := old.owner_id;
  new.week_key := old.week_key;
  new.kind := old.kind;
  new.item_id := old.item_id;
  new.owner_name := old.owner_name;
  new.updated_at := now();
  old_anns := coalesce(old.data -> 'anns', '[]');
  new_anns := coalesce(new.data -> 'anns', '[]');

  if uid = old.owner_id then
    if new.audience <> 'people' then new.recipients := '{}'; end if;
    if old.kind = 'note' then return new; end if;
    -- The owner's own annotations, as sent; everyone else's, as they were.
    for a in select * from jsonb_array_elements(new_anns) loop
      if jsonb_typeof(a) <> 'object' or coalesce(a ->> 'uid', uid::text) <> uid::text then continue; end if;
      a := a || jsonb_build_object('uid', uid);
      select x into o from jsonb_array_elements(old_anns) x where x ->> 'id' = a ->> 'id' limit 1;
      if o is not null and o ? 'ask' and a ? 'ask' then
        -- Keep staff replies; a new follow-up from the owner reopens the question.
        added := exists (select 1 from jsonb_array_elements(coalesce(a -> 'ask' -> 're', '[]')) r
                         where not (coalesce(o -> 'ask' -> 're', '[]') @> jsonb_build_array(r)));
        a := jsonb_set(a, '{ask}', (a -> 'ask') || jsonb_build_object(
          're', public.merge_replies(o -> 'ask' -> 're', a -> 'ask' -> 're'),
          'st', case when added then '"open"'::jsonb else coalesce(o -> 'ask' -> 'st', a -> 'ask' -> 'st') end));
      end if;
      out_anns := out_anns || jsonb_build_array(a);
    end loop;
    select out_anns || coalesce(jsonb_agg(x), '[]') into out_anns
      from jsonb_array_elements(old_anns) x where coalesce(x ->> 'uid', '') not in ('', uid::text);
    new.data := new.data || jsonb_build_object('anns', out_anns);
    return new;
  end if;

  -- Someone else: only their own part changes.
  new.audience := old.audience;
  new.recipients := old.recipients;
  new.editable := old.editable;
  if old.kind = 'set' and (old.data -> 'set' ->> 'ask') = 'true' and public.is_staff(old.course_id) then
    -- Staff reply to questions and mark them answered.
    for o in select * from jsonb_array_elements(old_anns) loop
      select x into a from jsonb_array_elements(new_anns) x where x ->> 'id' = o ->> 'id' limit 1;
      if a is not null and o ? 'ask' then
        o := jsonb_set(o, '{ask}', (o -> 'ask') || jsonb_build_object(
          're', public.merge_replies(o -> 'ask' -> 're', a -> 'ask' -> 're'),
          'st', case when a -> 'ask' ->> 'st' in ('open', 'answered') then a -> 'ask' -> 'st' else o -> 'ask' -> 'st' end));
      end if;
      out_anns := out_anns || jsonb_build_array(o);
    end loop;
    new.data := old.data || jsonb_build_object('anns', out_anns);
    return new;
  end if;
  if old.kind = 'set' and old.editable then
    -- Everyone shared with keeps their own annotations in the set.
    select coalesce(jsonb_agg(x), '[]') into out_anns
      from jsonb_array_elements(old_anns) x where coalesce(x ->> 'uid', '') <> uid::text;
    select out_anns || coalesce(jsonb_agg(x || jsonb_build_object('uid', uid)), '[]') into out_anns
      from jsonb_array_elements(new_anns) x
      where jsonb_typeof(x) = 'object' and coalesce(x ->> 'uid', uid::text) = uid::text;
    new.data := old.data || jsonb_build_object('anns', out_anns);
    return new;
  end if;
  raise exception 'Only its owner can change this' using errcode = '42501';
end $$;
create trigger shared_items_guard before insert or update on public.shared_items
  for each row execute function public.guard_shared_item();

alter table public.shared_items enable row level security;

create policy shared_read on public.shared_items for select to authenticated
  using (public.can_see_shared(course_id, owner_id, audience, recipients));
create policy shared_add on public.shared_items for insert to authenticated
  with check (owner_id = auth.uid() and public.can_contribute(course_id));
create policy shared_change on public.shared_items for update to authenticated
  using (owner_id = auth.uid()
         or (kind = 'set' and editable and audience in ('cohort', 'staff', 'people')
             and public.can_contribute(course_id) and public.can_see_shared(course_id, owner_id, audience, recipients))
         or (kind = 'set' and (data -> 'set' ->> 'ask') = 'true' and public.is_staff(course_id)))
  with check (public.is_member(course_id));
create policy shared_remove on public.shared_items for delete to authenticated
  using (owner_id = auth.uid());

grant select, insert, update, delete on public.shared_items to authenticated;
grant select, insert, update, delete on public.shared_items to service_role;
revoke all on public.shared_items from anon;
