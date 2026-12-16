-- Privacy-rule tests. Run with scripts/test-local.sh.
-- Each "as_user" switches to the signed-in role for one person.
\set ON_ERROR_STOP 1
set client_min_messages = notice;

create schema t;
grant usage on schema t to authenticated, anon;
create function t.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', u::text, false);
end $$;
create function t.ok(cond boolean, what text) returns void language plpgsql as $$
begin
  if cond is distinct from true then raise exception 'FAILED: %', what; end if;
  raise notice 'ok: %', what;
end $$;
create function t.n(q text) returns bigint language plpgsql as $$
declare c bigint;
begin
  execute 'select count(*) from (' || q || ') x' into c;
  return c;
end $$;
create function t.changed(q text) returns bigint language plpgsql as $$
declare c bigint;
begin
  execute q;
  get diagnostics c = row_count;
  return c;
end $$;
create function t.fails(q text, what text) returns void language plpgsql as $$
begin
  begin
    execute q;
  exception when others then
    raise notice 'ok: % (refused: %)', what, sqlerrm;
    return;
  end;
  raise exception 'FAILED (was allowed): %', what;
end $$;
grant execute on all functions in schema t to authenticated, anon;
create table t.ids (name text primary key, id uuid);
grant select, insert on t.ids to authenticated;

-- People
insert into auth.users (id, email, raw_user_meta_data) values
  ('00000000-0000-0000-0000-00000000000a', 'lead@example.org',  '{"full_name":"Kay"}'),
  ('00000000-0000-0000-0000-00000000000f', 'fac@example.org',   '{"full_name":"JM"}'),
  ('00000000-0000-0000-0000-0000000000a1', 'ana@example.org',   '{"full_name":"Ana"}'),
  ('00000000-0000-0000-0000-0000000000b1', 'ben@example.org',   '{"full_name":"Ben"}'),
  ('00000000-0000-0000-0000-0000000000c1', 'vis@example.org',   '{"full_name":"Vi"}'),
  ('00000000-0000-0000-0000-0000000000d1', 'out@example.org',   '{"full_name":"Out"}'),
  ('00000000-0000-0000-0000-0000000000e1', 'guest@example.org', '{"full_name":"Guest"}');

select t.ok((select count(*) from public.profiles) = 7, 'a profile is made for each new sign-in');

insert into public.course_members (course_id, user_id, role, status, tag)
select c.id, m.u::uuid, m.r::public.member_role, 'approved', m.tag
from public.courses c,
  (values ('00000000-0000-0000-0000-00000000000a','lead','Kay'),
          ('00000000-0000-0000-0000-00000000000f','facilitator','JM'),
          ('00000000-0000-0000-0000-0000000000a1','participant',null),
          ('00000000-0000-0000-0000-0000000000b1','participant',null),
          ('00000000-0000-0000-0000-0000000000c1','participant',null)) m(u, r, tag)
where c.slug = 'political-economy-101';

\set L   '''00000000-0000-0000-0000-00000000000a'''
\set F   '''00000000-0000-0000-0000-00000000000f'''
\set A   '''00000000-0000-0000-0000-0000000000a1'''
\set B   '''00000000-0000-0000-0000-0000000000b1'''
\set V   '''00000000-0000-0000-0000-0000000000c1'''
\set O   '''00000000-0000-0000-0000-0000000000d1'''
\set G   '''00000000-0000-0000-0000-0000000000e1'''
\set C   '(select id from public.courses where slug = ''political-economy-101'')'

-- A second course nobody here belongs to except Out, to check isolation.
insert into public.courses (slug, title) values ('other-course', 'Other');
insert into public.course_members (course_id, user_id, role, status)
select id, :O, 'lead', 'approved' from public.courses where slug = 'other-course';

set role authenticated;

------------------------------------------------------------------ annotations
select t.as_user(:A);
insert into public.annotation_sets (course_id, name) values (:C, 'My notes');
insert into t.ids select 'setA', id from public.annotation_sets where owner_id = :A;
insert into public.annotations (set_id, course_id, reading_key, kind, color, anchor, body)
select id, :C, 's3:r1', 'comment', 'yellow', '{"p":1}', 'private thought' from t.ids where name = 'setA';
select t.ok(t.n('select * from public.annotations') = 1, 'Ana sees her own annotation');

select t.as_user(:B);
select t.ok(t.n('select * from public.annotations') = 0, 'Ben cannot see Ana''s private annotation');
select t.fails($$insert into public.annotations (set_id, course_id, reading_key, kind, anchor)
  select id, (select id from public.courses where slug='political-economy-101'), 's3:r1', 'highlight', '{}' from t.ids where name = 'setA'$$,
  'Ben cannot add to a set he cannot see');
select t.as_user(:F);
select t.ok(t.n('select * from public.annotations') = 0, 'facilitator cannot see Ana''s private annotation');
select t.as_user(:L);
select t.ok(t.n('select * from public.annotations') = 1, 'Course Lead can see Ana''s annotation');
select t.as_user(:V);
select t.ok(t.n('select * from public.annotations') = 0, 'another participant (Vi) cannot see Ana''s private annotation');
select t.as_user(:O);
select t.ok(t.n('select * from public.annotations') = 0, 'outsider cannot see Ana''s annotation');

select t.as_user(:A);
insert into public.annotation_set_shares (set_id, target_user) select id, :B from t.ids where name = 'setA';
select t.as_user(:B);
select t.ok(t.n('select * from public.annotations') = 1, 'Ben sees Ana''s set once she shares it with him');
select t.ok(t.changed($q$update public.annotations set body = 'hacked'$q$) = 0,
  'Ben cannot edit Ana''s shared annotation');
select t.as_user(:F);
select t.ok(t.n('select * from public.annotations') = 0, 'facilitator still cannot see it (shared with Ben only)');
select t.as_user(:A);
insert into public.annotation_set_shares (set_id, to_staff) select id, true from t.ids where name = 'setA';
select t.as_user(:F);
select t.ok(t.n('select * from public.annotations') = 1, 'facilitator sees it once shared with the facilitator team');

select t.as_user(:F);
insert into public.annotation_sets (course_id, name, is_facilitator_set) values (:C, 'Facilitator notes', true);
insert into public.annotations (set_id, course_id, reading_key, kind, anchor, body)
select id, :C, 's3:r1', 'comment', '{}', 'for everyone' from public.annotation_sets where is_facilitator_set;
select t.as_user(:V);
select t.ok(t.n('select * from public.annotations') = 1, 'Vi sees only the facilitator set (Ana shared hers with Ben and the facilitators)');
select t.as_user(:A);
select t.fails($$insert into public.annotation_sets (course_id, name, is_facilitator_set) values ((select id from public.courses where slug='political-economy-101'), 'fake', true)$$,
  'participant cannot make a facilitator set');
select t.ok(t.n('select * from public.annotations') = 2, 'Ana sees her own annotation and the facilitator set');
select t.as_user(:O);
select t.ok(t.n('select * from public.annotations') = 0, 'outsider sees no facilitator notes');

------------------------------------------------------------------ staff-only records
select t.as_user(:F);
insert into public.class_list (course_id, name, email, phone, access_needs, dietary)
values (:C, 'Ana', 'ana@example.org', '555', 'large print', 'vegan');
insert into public.evaluations (course_id, subject_name, body) values (:C, 'Ana', 'strong contributions');
select t.ok(t.n('select * from public.class_list') = 4, 'facilitator sees the Class List (three approved participants plus one typed row)');
select t.as_user(:A);
select t.ok(t.n('select * from public.class_list') = 1, 'participant sees only her own Class List row');
select t.ok(t.n('select * from public.class_list where user_id is distinct from ' || quote_literal(:A)) = 0,
  'participant cannot see anyone else''s Class List row');
select t.ok(t.n('select * from public.evaluations') = 0, 'participant cannot see Evaluations');
select t.fails($$insert into public.class_list (course_id, name) values ((select id from public.courses where slug='political-economy-101'), 'x')$$,
  'participant cannot add to the Class List');
select t.as_user(:V);
select t.ok(t.n('select * from public.class_list') = 1, 'Vi sees only her own Class List row');
select t.as_user(:B);
select t.ok(t.changed($q$update public.class_list set dietary = 'changed by Ben' where user_id <> auth.uid() or user_id is null$q$) = 0,
  'Ben cannot change anyone else''s Class List row');
select t.as_user(:O);
select t.ok(t.n('select * from public.class_list') = 0, 'outsider cannot see the Class List');
select t.as_user(:L);
select t.ok(t.changed($q$update public.evaluations set body = 'changed'$q$) = 0,
  'lead cannot edit the facilitator''s evaluation note');
select t.ok(t.changed($q$delete from public.evaluations$q$) = 1,
  'lead can remove the facilitator''s evaluation note');

------------------------------------------------------------------ roster and emails
select t.as_user(:A);
select t.ok(t.n('select * from public.course_roster((select id from public.courses where slug=''political-economy-101''))') = 0,
  'participant cannot list emails');
select t.ok(t.n('select * from public.profiles') = 5, 'participant sees the names of people in the course');
select t.as_user(:F);
select t.ok(t.n('select * from public.course_roster((select id from public.courses where slug=''political-economy-101'')) where email is not null') = 5,
  'facilitator can list members with emails');

------------------------------------------------------------------ roles
select t.as_user(:A);
select t.ok(t.changed($q$update public.course_members set role = 'lead'$q$) = 0,
  'participant cannot change roles');
select t.as_user(:F);
select t.ok(t.changed($q$update public.course_members set status = 'removed' where user_id = '00000000-0000-0000-0000-0000000000b1'$q$) = 0,
  'facilitator cannot remove a participant directly');
select t.fails($$insert into public.invitations (course_id, email, role) values ((select id from public.courses where slug='political-economy-101'), 'x@example.org', 'participant')$$,
  'facilitator cannot invite directly');

------------------------------------------------------------------ joining
select t.as_user(:L);
select t.fails($$insert into public.invitations (course_id, email, role) values ((select id from public.courses where slug='political-economy-101'), 'someone@example.org', 'visitor')$$,
  'the Visitor role is gone: nobody can be invited as a visitor');
select t.fails($$update public.course_members set role = 'visitor' where user_id = '00000000-0000-0000-0000-0000000000c1'$$,
  'the Visitor role is gone: no member can be made a visitor');
insert into public.invitations (course_id, email, role) values (:C, 'guest@example.org', 'participant');
select t.as_user(:G);
select t.ok(public.join_course('political-economy-101') = 'approved', 'invited person joins straight away');
select t.ok(public.my_role(:C) = 'participant', 'invited person gets the role they were invited with');
select t.as_user(:O);
select t.ok(public.join_course('political-economy-101') = 'pending', 'uninvited person waits for approval');
select t.ok(t.n('select * from public.course_content') = 0, 'pending person sees no course content');
select t.ok(t.n('select * from public.profiles where id <> auth.uid()') = 0, 'pending person sees no classmates');
select t.as_user(:L);
select t.ok(t.n('select * from public.course_members where status = ''pending''') = 1, 'lead sees the join request');
update public.course_members set status = 'approved', decided_at = now(), decided_by = auth.uid()
  where user_id = :O and course_id = :C;
select t.as_user(:O);
select t.ok(public.my_role(:C) = 'participant', 'approved request makes a participant');
select t.as_user(:L);
update public.course_members set status = 'removed' where user_id = :O and course_id = :C;

------------------------------------------------------------------ quizzes
select t.as_user(:F);
insert into public.quiz_keys (course_id, week_key, data)
values (:C, 's3', '{"questions":{"q1":{"correct":"b","points":1},"q2":{"correct":"a","points":2}}}');
select t.as_user(:A);
select t.ok(t.n('select * from public.quiz_keys') = 0, 'participant cannot read the answer key');
select t.fails($$insert into public.quiz_attempts (course_id, week_key) values ((select id from public.courses where slug='political-economy-101'), 's3')$$,
  'participant cannot start a closed quiz');
select t.as_user(:F);
insert into public.course_content (course_id, key, data) values (:C, 'quiz:s3', '{"open":true}');
select t.as_user(:A);
insert into public.quiz_attempts (course_id, week_key, auto_score, answers)
values (:C, 's3', 100, '{"mcq":{"q1":"b","q2":"c"}}');
select t.ok((select auto_score from public.quiz_attempts) is null, 'participant cannot set her own score');
update public.quiz_attempts set answers = '{"mcq":{"q1":"b","q2":"a"}}';
select t.ok(public.submit_quiz((select id from public.quiz_attempts)) = 3, 'quiz is scored against the hidden key');
select t.ok(t.changed($q$update public.quiz_attempts set answers = '{}'$q$) = 0, 'submitted quiz cannot be changed');
select t.as_user(:B);
select t.ok(t.n('select * from public.quiz_attempts') = 0, 'Ben cannot see Ana''s quiz');

------------------------------------------------------------------ text layers
select t.as_user(:F);
select t.fails($$insert into public.course_content (course_id, key, data) values ((select id from public.courses where slug='political-economy-101'), 'pup-proto-layers', '{"layers":[]}')$$,
  'facilitator cannot put text layers in force');
insert into public.course_content (course_id, key, data) values (:C, 'pup-proto-layerreqs', '{"reqs":[{"id":"r1","kind":"add","st":"pending"}]}');
select t.ok(t.n($$select * from public.course_content where key = 'pup-proto-layerreqs'$$) = 1, 'facilitator can ask for a new text layer');
select t.as_user(:L);
insert into public.course_content (course_id, key, data) values (:C, 'pup-proto-layers', '{"layers":[{"id":"x","ref":"w05-r1","changes":[]}]}');
select t.ok(t.n($$select * from public.course_content where key = 'pup-proto-layers'$$) = 1, 'course lead can put text layers in force');
select t.as_user(:F);
select t.ok(t.n($$select * from public.course_content where key = 'pup-proto-layers'$$) = 1, 'facilitator reads the text layers');
select t.fails($$update public.course_content set data = '{"layers":[]}' where key = 'pup-proto-layers'$$,
  'facilitator cannot change the text layers in force');
select t.fails($$delete from public.course_content where key = 'pup-proto-layers'$$,
  'facilitator cannot delete the text layers in force');
select t.as_user(:A);
select t.ok(t.n($$select * from public.course_content where key = 'pup-proto-layers'$$) = 1, 'participant reads the text layers, so readings show corrected text');
select t.ok(t.changed($$update public.course_content set data = '{"layers":[]}' where key = 'pup-proto-layers'$$) = 0,
  'participant cannot change the text layers');

------------------------------------------------------------------ feedback
select t.as_user(:F);
insert into public.feedback (course_id, target_kind, target_id, question_id, points, body)
select :C, 'quiz', id, 'd1', 3, 'good' from public.quiz_attempts;
select t.as_user(:A);
select t.ok(t.n('select * from public.feedback') = 1, 'Ana sees feedback on her quiz');
select t.fails($$insert into public.feedback (course_id, target_kind, target_id, body) select course_id, 'quiz', id, 'self-praise' from public.quiz_attempts$$,
  'participant cannot write feedback');
select t.as_user(:B);
select t.ok(t.n('select * from public.feedback') = 0, 'Ben cannot see Ana''s feedback');
select t.as_user(:L);
select t.ok(t.changed($q$update public.feedback set body = 'x'$q$) = 0,
  'lead cannot edit the facilitator''s comment');

------------------------------------------------------------------ questions for facilitators
select t.as_user(:A);
insert into public.reader_questions (course_id, reading_key, anchor, body) values (:C, 's3:r1', '{}', 'what does this mean?');
select t.as_user(:B);
select t.ok(t.n('select * from public.reader_questions') = 0, 'Ben cannot see Ana''s question');
select t.as_user(:F);
insert into public.reader_question_replies (question_id, body) select id, 'it means...' from public.reader_questions;
select t.as_user(:A);
select t.ok(t.n('select * from public.reader_question_replies') = 1, 'Ana sees the facilitator''s reply');

------------------------------------------------------------------ slide notes
select t.as_user(:A);
insert into public.slide_notes (course_id, deck_key, slide_index, body) values (:C, 's3', 1, 'my slide note');
select t.as_user(:L);
select t.ok(t.n('select * from public.slide_notes') = 0, 'lead cannot see an unshared slide note');
select t.as_user(:A);
insert into public.slide_note_shares (note_id, target_user) select id, :B from public.slide_notes;
select t.as_user(:B);
select t.ok(t.n('select * from public.slide_notes') = 1, 'Ben sees the slide note shared with him');
select t.as_user(:L);
select t.ok(t.n('select * from public.slide_notes') = 1, 'lead sees every shared slide note');
select t.as_user(:F);
select t.ok(t.n('select * from public.slide_notes') = 0, 'facilitator cannot see a note shared only with Ben');

------------------------------------------------------------------ approvals
select t.as_user(:F);
insert into public.approvals (course_id, kind, payload) values (:C, 'reading.add', '{"title":"x"}');
select t.fails($$update public.approvals set status = 'approved'$$, 'facilitator cannot approve their own request');
select t.as_user(:A);
select t.ok(t.n('select * from public.approvals') = 0, 'participant cannot see approvals');
select t.as_user(:L);
select t.ok(t.changed($q$update public.approvals set status = 'approved', decided_by = auth.uid()$q$) = 1,
  'lead approves');

------------------------------------------------------------------ wiki
select t.as_user(:A);
insert into public.wiki_terms (course_id, title, request_reason) values (:C, 'Surplus value', 'key term');
select t.fails($$insert into public.wiki_terms (course_id, title, status) values ((select id from public.courses where slug='political-economy-101'), 'Value', 'approved')$$,
  'participant cannot add an approved term directly');
select t.as_user(:B);
select t.ok(t.n('select * from public.wiki_terms') = 0, 'Ben cannot see Ana''s pending request');
select t.as_user(:F);
update public.wiki_terms set status = 'approved', decided_by = auth.uid();
select t.as_user(:B);
insert into public.wiki_revisions (term_id, body) select id, 'Surplus value is...' from public.wiki_terms;
select t.ok(t.n('select * from public.wiki_revisions') = 1, 'anyone in the cohort edits an approved term');
select t.as_user(:V);
select t.ok(t.n('select * from public.wiki_revisions') = 1, 'Vi reads the wiki');


------------------------------------------------------------------ personal and staff storage
select t.as_user(:A);
insert into public.user_state (course_id, key, data) values (:C, 'pup-proto-s3', '{"read":{"r1":true}}');
select t.ok(t.n('select * from public.user_state') = 1, 'Ana saves her own work');
select t.as_user(:L);
select t.ok(t.n('select * from public.user_state') = 0, 'not even the lead sees Ana''s saved personal state');
select t.as_user(:V);
insert into public.user_state (course_id, key, data) values (:C, 'theme', '"dark"');
select t.ok(t.n('select * from public.user_state') = 1, 'Vi keeps personal settings');
select t.as_user(:F);
insert into public.staff_content (course_id, key, data) values (:C, 'people', '{"roster":[]}');
select t.as_user(:A);
select t.ok(t.n('select * from public.staff_content') = 0, 'participant cannot see staff content');
select t.fails($$insert into public.staff_content (course_id, key, data) values ((select id from public.courses where slug='political-economy-101'), 'x', '{}')$$,
  'participant cannot write staff content');
select t.as_user(:L);
select t.ok(t.n('select * from public.staff_content') = 1, 'lead sees staff content');

------------------------------------------------------------------ profile page
select t.as_user(:A);
select t.ok(t.changed($q$update public.class_list set name = 'Ana R.', pronouns = 'she/her', phone = '555-0101',
  access_needs = 'captions', dietary = 'vegan', email = 'fake@example.org' where user_id = auth.uid()$q$) = 1,
  'Ana updates her own profile details');
select t.ok((select email from public.class_list where user_id = auth.uid()) = 'ana@example.org',
  'Ana''s row keeps her sign-in email even if she tries to change it');
select t.fails($$update public.class_list set user_id = '00000000-0000-0000-0000-0000000000b1' where user_id = auth.uid()$$,
  'Ana cannot hand her row to Ben');
select t.as_user(:F);
select t.ok((select pronouns || ' ' || dietary from public.class_list where name = 'Ana R.') = 'she/her vegan',
  'facilitator sees Ana''s pronouns and dietary restrictions');
select t.as_user(:V);
select t.ok(t.changed($q$update public.class_list set dietary = 'no nuts' where user_id = auth.uid()$q$) = 1, 'Vi fills in her own row');
select t.ok(t.n('select * from public.class_list') = 1, 'Vi sees only her own row');
select t.fails($$insert into public.class_list (course_id, user_id, name) values ((select id from public.courses where slug='political-economy-101'), '00000000-0000-0000-0000-0000000000a1', 'x')$$,
  'Vi cannot add a row for someone else');
select t.as_user(:O);
select t.fails($$insert into public.class_list (course_id, user_id, name) values ((select id from public.courses where slug='political-economy-101'), auth.uid(), 'Out')$$,
  'outsider cannot add a row in a course they are not in');
select t.as_user(:B);
select t.ok(t.n('select * from public.class_list') = 1, 'Ben still sees only his own row');

------------------------------------------------------------------ quiz screen log
select t.as_user(:A);
insert into public.quiz_screen_log (course_id, week_key, window_at) values (:C, 'pup-proto-s3', 1000);
select t.ok(t.changed($q$update public.quiz_screen_log set away_count = 2,
  away = '[{"why":"window lost focus","at":30},{"why":"switched tab or app","at":80}]' where user_id = auth.uid()$q$) = 1,
  'Ana''s quiz records each time she leaves the quiz screen');
update public.quiz_screen_log set away_count = 0, away = '[]' where user_id = auth.uid();
select t.ok((select away_count from public.quiz_screen_log where user_id = auth.uid()) = 2,
  'Ana cannot lower her own click-out count');
update public.quiz_screen_log set submitted_at = now(), score = '7/10', secs = 600 where user_id = auth.uid();
select t.ok(t.changed($$update public.quiz_screen_log set away = '[]', away_count = 0, submitted_at = null where user_id = auth.uid()$$) = 0
  and (select away_count from public.quiz_screen_log where user_id = auth.uid()) = 2,
  'Ana cannot change her row after submitting');
select t.as_user(:B);
select t.ok(t.n('select * from public.quiz_screen_log') = 0, 'Ben cannot see Ana''s click-outs');
select t.fails($$insert into public.quiz_screen_log (course_id, week_key, window_at, user_id) values ((select id from public.courses where slug='political-economy-101'), 'pup-proto-s3', 1000, '00000000-0000-0000-0000-0000000000a1')$$,
  'Ben cannot write a row for Ana');
select t.as_user(:O);
select t.fails($$insert into public.quiz_screen_log (course_id, week_key, window_at) values ((select id from public.courses where slug='political-economy-101'), 'pup-proto-s3', 1000)$$,
  'someone removed from the course cannot take the quiz');
select t.as_user(:F);
select t.ok((select away_count from public.quiz_screen_log where user_id = :A) = 2, 'facilitator sees Ana''s click-out count');
select t.ok(t.changed('update public.quiz_screen_log set away_count = 0') = 0, 'facilitator cannot change Ana''s count');
select t.as_user(:L);
select t.ok(t.n('select * from public.quiz_screen_log') = 1, 'Course Lead sees the screen log');
select t.fails('delete from public.quiz_screen_log', 'nobody can delete the screen log');

------------------------------------------------------------------ ready-made reading voices
select t.as_user(:F);
insert into public.tts_chunks (course_id, voice, hash, ph, status) values
  (:C, 'bf_emma', '0123456789abcdef0123456789abcdef', 'hɛlˈoʊ', 'done');
select t.ok((select status from public.tts_chunks limit 1) = 'pending', 'a facilitator can ask for a piece, but not mark it made');
select t.as_user(:A);
select t.fails($$insert into public.tts_chunks (course_id, voice, hash, ph) values ((select id from public.courses where slug='political-economy-101'), 'bf_emma', 'ffffffffffffffffffffffffffffffff', 'x')$$,
  'a participant cannot ask for pieces');
select t.ok(t.n('select * from public.tts_chunks') = 0, 'a participant cannot read the pieces table');
select t.ok((select status from public.tts_status(:C, 'bf_emma', array['0123456789abcdef0123456789abcdef'])) = 'pending',
  'a participant can check which pieces are ready');
reset role;
insert into storage.objects (bucket_id, name) select 'tts', id || '/bf_emma/0123456789abcdef0123456789abcdef.mp3' from public.courses where slug = 'political-economy-101';
set role authenticated;
select t.as_user(:A);
select t.ok(t.n($$select * from storage.objects where bucket_id = 'tts'$$) = 1, 'a participant can download the course''s voice audio');
select t.as_user(:O);
select t.ok(t.n($$select * from storage.objects where bucket_id = 'tts'$$) = 0, 'an outsider cannot download it');
select t.ok((select count(*) from public.tts_status((select id from public.courses where slug='political-economy-101'), 'bf_emma', array['0123456789abcdef0123456789abcdef'])) = 0,
  'an outsider learns nothing from the status check');

------------------------------------------------------------------ more than one course
reset role;
insert into public.site_admins (email) values ('guest@example.org');
set role authenticated;
select t.as_user(:A);
select t.ok((select count(*) from public.my_courses()) = 1, 'a participant''s course list shows only their own course');
select t.ok(not public.is_site_admin(), 'a participant is not a Site Admin');
select t.fails($$select public.create_course('Sneaky', 'sneaky', 'ana@example.org')$$, 'a participant cannot create a course');
select t.ok(t.n('select * from public.site_admins') = 0, 'a participant cannot see the Site Admin list');
select t.fails($$insert into public.site_admins (email) values ('ana@example.org')$$, 'a participant cannot make themself a Site Admin');
select t.ok(t.n('select * from public.course_settings') = 0, 'a participant cannot read the course''s Drive folders and Syllabus Doc');
select t.as_user(:L);
select t.fails($$select public.create_course('Lead''s own', 'leads-own', 'lead@example.org')$$, 'a Course Lead who is not a Site Admin cannot create a course');
select t.ok(t.n('select * from public.course_settings') = 1, 'the Course Lead reads their course''s settings');
select t.ok(t.changed($$update public.course_settings set syllabus_doc = 'docABCDEFGHIJ' where course_id = (select id from public.courses where slug='political-economy-101')$$) = 1,
  'the Course Lead can change the course''s Syllabus Doc');
select t.as_user(:F);
select t.ok(t.changed($$update public.course_settings set syllabus_doc = 'x' $$) = 0, 'a Facilitator cannot change the course settings');

select t.as_user(:G);
select t.ok(public.is_site_admin(), 'a Site Admin is recognised by email');
select t.ok((select count(*) from public.my_courses()) = 2, 'a Site Admin sees every course in the list');
select t.ok(public.create_course('Imperialism 101', 'imperialism-101', 'Lead@Example.org', array['folderAAAAAAAAAA'], 'docAAAAAAAAAA', 4) = 'imperialism-101',
  'a Site Admin creates a blank course');
select t.ok(public.create_course('Political Economy 102', 'political-economy-102', 'fac@example.org', '{}', null, null, 'political-economy-101') = 'political-economy-102',
  'a Site Admin creates a course as a copy of another');
select t.fails($$select public.create_course('Again', 'imperialism-101', 'lead@example.org')$$, 'two courses cannot share a link name');
select t.fails($$select public.create_course('Bad', 'Bad Name!', 'lead@example.org')$$, 'a link name must be lowercase letters, numbers and hyphens');
select t.fails($$select public.create_course('No lead', 'no-lead', 'not-an-email')$$, 'a course needs a valid Course Lead email');
select t.ok(t.n($$select * from public.course_content where course_id = (select id from public.courses where slug='imperialism-101')$$) = 0,
  'a Site Admin cannot read a course''s content without being in it');
select t.ok(t.changed($$delete from public.site_admins where email = 'guest@example.org'$$) = 0, 'a Site Admin cannot remove themself');
reset role;
select t.ok((select jsonb_array_length(data -> 'weeks') from public.course_content c join public.courses k on k.id = c.course_id
             where k.slug = 'imperialism-101' and c.key = 'pup-proto-global') = 4, 'the blank course starts with the weeks asked for');
select t.ok((select count(*) from public.course_members m join public.courses k on k.id = m.course_id where k.slug in ('imperialism-101','political-economy-102')) = 0,
  'a new course starts with no members');
select t.ok((select count(*) from public.reading_texts x join public.courses k on k.id = x.course_id where k.slug = 'political-economy-102')
          = (select count(*) from public.reading_texts x join public.courses k on k.id = x.course_id where k.slug = 'political-economy-101'),
  'the copy gets the reading texts');
select t.ok((select count(*) from public.quiz_keys x join public.courses k on k.id = x.course_id where k.slug = 'political-economy-102')
          = (select count(*) from public.quiz_keys x join public.courses k on k.id = x.course_id where k.slug = 'political-economy-101'),
  'the copy gets the quiz answer keys');
select t.ok((select count(*) from public.annotations x join public.courses k on k.id = x.course_id where k.slug = 'political-economy-102') = 0,
  'the copy gets nobody''s annotations');
set role authenticated;

select t.as_user(:L);
select t.ok(public.join_course('imperialism-101') = 'approved', 'the invited Course Lead joins the new course on first sign-in');
select t.ok(public.my_role((select id from public.courses where slug='imperialism-101')) = 'lead', 'and is its Course Lead');
select t.ok((select count(*) from public.my_courses()) = 2, 'the Course Lead now lists both their courses');
select t.ok(t.n($$select * from public.course_settings where course_id = (select id from public.courses where slug='imperialism-101')$$) = 1,
  'the new course''s Lead reads its Drive settings');
select t.as_user(:F);
select t.ok(t.n($$select * from public.course_settings where course_id = (select id from public.courses where slug='imperialism-101')$$) = 0,
  'a Facilitator of another course cannot read the new course''s settings');
select t.ok(t.n($$select * from public.course_content where course_id = (select id from public.courses where slug='imperialism-101')$$) = 0,
  'nor its content');
select t.ok(public.join_course('political-economy-102') = 'approved', 'the copy''s invited Course Lead (a Facilitator elsewhere) joins it');
select t.ok(t.n($$select * from public.course_content where course_id = (select id from public.courses where slug='political-economy-102')$$) > 0,
  'and reads its copied content');
select t.as_user(:A);
select t.ok(public.join_course('imperialism-101') = 'pending', 'anyone else opening the new course''s link asks to join');
select t.ok(t.n($$select * from public.course_content where course_id = (select id from public.courses where slug='imperialism-101')$$) = 0,
  'and sees nothing until approved');
reset role;
set role service_role;
select count(*) >= 2 as service_role_reads_course_settings from public.course_settings;
reset role;
set role authenticated;

------------------------------------------------------------------ lab submissions
reset role;
select id as lab_course from public.courses where slug = 'political-economy-101' \gset
set role service_role;
insert into public.lab_submissions (course_id, module_id, user_id, week_key, lab_title, user_name, notebook)
values (:'lab_course', 'lab-seed', '00000000-0000-0000-0000-0000000000a1', 's13', 'Lab', 'Ana', '{"cells":[]}');
\echo '  ok: the server (service role) records a Lab submission'
reset role;
set role authenticated;
select t.as_user(:A);
select t.ok(t.n('select * from public.lab_submissions') = 1, 'Ana sees her own Lab submission');
select t.ok(t.changed($$update public.lab_submissions set points = 10$$) = 0, 'Ana cannot grade her own Lab');
select t.fails($$insert into public.lab_submissions (course_id, module_id, user_id, week_key, notebook)
  values ((select id from public.courses where slug='political-economy-101'), 'lab-x', '00000000-0000-0000-0000-0000000000a1', 's13', '{}')$$,
  'participants cannot write Lab submissions directly (only the server can)');
select t.as_user(:B);
select t.ok(t.n('select * from public.lab_submissions') = 0, 'Ben cannot see Ana''s Lab submission');
select t.as_user(:O);
select t.ok(t.n('select * from public.lab_submissions') = 0, 'a lead of another course cannot see it');
select t.as_user(:F);
select t.ok(t.n('select * from public.lab_submissions') = 1, 'facilitator sees Ana''s Lab submission');
select t.ok(t.changed($$update public.lab_submissions set points = 8, max_points = 10, graded_by = 'JM', status = 'returned', notebook = '{"cells":["forged"]}'$$) = 1, 'facilitator grades the Lab');
select t.ok(t.n($$select * from public.lab_submissions where points = 8 and notebook = '{"cells":[]}'::jsonb$$) = 1, 'grading cannot change the submitted notebook');

------------------------------------------------------------------ wiki pages
-- Ana (participant) requests a term.
select t.as_user(:A);
insert into public.wiki_pages (course_id, id, data) values (:C, 'w1',
  '{"id":"w1","slug":"surplus-value","st":"approved","by":"Kay","apBy":"Kay","revs":[{"at":1,"by":"Kay","title":"Surplus value","body":"Ana''s first try"}]}');
select t.ok(t.n($$select * from public.wiki_pages where id = 'w1' and status = 'pending' and data->>'by' = 'participant' and not data ? 'apBy'$$) = 1,
  'a participant''s new term is saved as a request, whatever the page says');
select t.ok(t.n($$select * from public.wiki_pages where id = 'w1' and data->'revs'->0->>'by' = 'participant' and data->'revs'->0->>'uid' = '00000000-0000-0000-0000-0000000000a1'$$) = 1,
  'the database records who wrote the first version');
select t.ok(t.changed($$update public.wiki_pages set data = jsonb_set(data, '{st}', '"approved"') where id = 'w1'$$) = 1
  and t.n($$select * from public.wiki_pages where id = 'w1' and status = 'pending'$$) = 1,
  'the requester cannot approve their own request');
select t.as_user(:B);
select t.ok(t.n('select * from public.wiki_pages') = 0, 'Ben cannot see Ana''s request');
select t.fails($$insert into public.wiki_pages (course_id, id, data) values ((select id from public.courses where slug='political-economy-101'), 'w1', '{"id":"w1","st":"pending","revs":[]}')$$,
  'Ben cannot overwrite Ana''s request');
select t.ok(t.changed($$update public.wiki_pages set data = jsonb_set(data, '{st}', '"withdrawn"') where id = 'w1'$$) = 0,
  'Ben cannot withdraw Ana''s request');
select t.as_user(:O);
select t.ok(t.n('select * from public.wiki_pages') = 0, 'a lead of another course cannot see the wiki');
select t.fails($$insert into public.wiki_pages (course_id, id, data) values ((select id from public.courses where slug='political-economy-101'), 'wx', '{"id":"wx","st":"pending","revs":[]}')$$,
  'someone outside the course cannot request a term');
select t.as_user(:F);
select t.ok(t.n('select * from public.wiki_pages') = 1, 'a facilitator sees the request');
update public.wiki_pages set data = data || '{"st":"approved","apBy":"JM","apAt":5}' where id = 'w1';
select t.ok(t.n($$select * from public.wiki_pages where id = 'w1' and status = 'approved'$$) = 1, 'a facilitator approves it');
-- Ben edits the approved page, trying to rename and delete it too.
select t.as_user(:B);
select t.ok(t.n('select * from public.wiki_pages') = 1, 'Ben now reads the approved page');
update public.wiki_pages set data = data
  || '{"st":"deleted","slug":"bens-page"}'
  || jsonb_build_object('revs', (data->'revs') || '[{"at":10,"by":"JM","title":"Ben''s page","body":"Surplus value is unpaid labour."}]'::jsonb)
  where id = 'w1';
select t.ok(t.n($$select * from public.wiki_pages where id = 'w1' and status = 'approved' and data->>'slug' = 'surplus-value'
  and jsonb_array_length(data->'revs') = 2 and data->'revs'->1->>'title' = 'Surplus value' and data->'revs'->1->>'by' = 'participant'
  and data->'revs'->1->>'uid' = '00000000-0000-0000-0000-0000000000b1'$$) = 1,
  'a participant adds a version to an approved page, but cannot rename or delete it');
-- Vi saves from an older copy at the same time: both versions are kept.
select t.as_user(:V);
update public.wiki_pages set data = jsonb_set(data, '{revs}', (data->'revs'->0) || '[]'::jsonb || jsonb_build_array(data->'revs'->0, '{"at":11,"by":"participant","title":"Surplus value","body":"Vi''s version"}'::jsonb))
  where id = 'w1';
select t.ok(t.n($$select * from public.wiki_pages where id = 'w1' and jsonb_array_length(data->'revs') = 3 and data->'revs'->2->>'body' = 'Vi''s version'$$) = 1,
  'two people editing at once both keep their version');
select t.ok(t.changed($$delete from public.wiki_pages where id = 'w1'$$) = 0, 'a participant cannot delete a page for good');
select t.as_user(:F);
select t.ok(t.changed($$delete from public.wiki_pages where id = 'w1'$$) = 0, 'a facilitator cannot delete a page for good');
update public.wiki_pages set data = data || '{"st":"deleted","del":{"by":"JM","at":20,"reason":"dup"}}' where id = 'w1';
select t.as_user(:A);
select t.ok(t.n($$select * from public.wiki_pages where status = 'deleted'$$) = 1, 'everyone still sees that a page was deleted');
select t.ok(t.changed($$update public.wiki_pages set data = jsonb_set(data, '{st}', '"approved"') where id = 'w1'$$) = 0,
  'a participant cannot restore a deleted page');
-- Ana's quotations are her own.
insert into public.user_state (course_id, key, data) values (:C, 'pup-wiki-quotes', '[{"id":"q1","by":"participant","q":"A quote"}]');
select t.as_user(:B);
select t.ok(t.n($$select * from public.user_state where key = 'pup-wiki-quotes'$$) = 0, 'Ben cannot see Ana''s quotations');
select t.as_user(:L);
select t.ok(t.changed($$delete from public.wiki_pages where id = 'w1'$$) = 1, 'the course lead deletes a page for good');

------------------------------------------------------------------ answers for grading
select t.as_user(:A);
insert into public.week_submissions (course_id, user_id, week_key, kind, item_id, data) values
  (:C, :A, 'pup-proto-s3', 'practice', 's1', '{"id":"s1","who":"You","q":"Why?","text":"Because of unpaid labour.","status":"Returned","comments":[{"by":"JM","text":"forged"}]}'),
  (:C, :A, 'pup-proto-s3', 'quiz', 'qs1', '{"id":"qs1","who":"You","auto":8,"answers":[{"q":"Q1","max":5,"text":"A1","pts":5},{"q":"Q2","max":3,"text":"A2"}]}');
select t.ok(t.n($$select * from public.week_submissions where data->>'status' = 'Submitted' and data->'comments' = '[]'::jsonb$$) = 1,
  'a participant cannot send an answer already returned with comments');
select t.ok(t.n($$select * from public.week_submissions where kind = 'quiz' and data->'answers'->0->'pts' = 'null'::jsonb$$) = 1,
  'a participant cannot grade their own quiz');
select t.ok(t.n($$select * from public.week_submissions where user_name = 'Ana R.'$$) = 2, 'the database records who sent the answers (their Class List name)');
select t.ok(t.changed($$update public.week_submissions set data = data || '{"status":"Returned"}'$$) = 0,
  'a participant cannot change answers after sending them');
insert into public.week_submissions (course_id, user_id, week_key, kind, item_id, data) values (:C, :B, 'pup-proto-s3', 'practice', 's9', '{}');
select t.ok(t.n($$select * from public.week_submissions where item_id = 's9' and user_id = auth.uid()$$) = 1,
  'answers are always saved as the person who sent them');
select t.as_user(:B);
select t.ok(t.n('select * from public.week_submissions') = 0, 'Ben cannot see Ana''s answers');
select t.as_user(:O);
select t.ok(t.n('select * from public.week_submissions') = 0, 'a lead of another course cannot see them');
select t.as_user(:F);
select t.ok(t.n('select * from public.week_submissions') = 3, 'a facilitator sees Ana''s answers to grade');
update public.week_submissions set data = data || '{"status":"Returned","text":"forged","comments":[{"by":"JM","text":"Good."}]}' where kind = 'practice';
update public.week_submissions set data = jsonb_set(jsonb_set(data, '{answers,0,pts}', '4'), '{answers,0,text}', '"forged"') where kind = 'quiz';
select t.ok(t.n($$select * from public.week_submissions where kind = 'practice' and data->>'status' = 'Returned' and data->>'text' = 'Because of unpaid labour.'
  and data->'comments'->0->>'text' = 'Good.'$$) = 1, 'a facilitator returns an answer with a comment, but cannot change the answer');
select t.ok(t.n($$select * from public.week_submissions where kind = 'quiz' and (data->'answers'->0->>'pts')::numeric = 4 and data->'answers'->0->>'text' = 'A1'$$) = 1,
  'a facilitator grades a quiz answer, but cannot change it');
select t.fails($$delete from public.week_submissions$$, 'nobody deletes sent answers');
select t.as_user(:A);
select t.ok(t.n($$select * from public.week_submissions where item_id = 's1' and data->'comments'->0->>'text' = 'Good.'$$) = 1, 'Ana sees the facilitator''s comment');
------------------------------------------------------------------ discussion board
select t.as_user(:A);
insert into public.discussion_posts (course_id, title, body, user_id, author_name, author_role, pinned)
values (:C, '  Is labour-power a commodity?  ', 'Opening post', :B, 'Forged', 'lead', true);
select t.ok(t.n($$select * from public.discussion_posts where title = 'Is labour-power a commodity?'
  and user_id = '00000000-0000-0000-0000-0000000000a1' and author_name = 'Ana' and author_role = 'participant' and not pinned$$) = 1,
  'a participant starts a topic; author, name and role come from the class list, and they cannot pin it');
insert into t.ids select 'topic', id from public.discussion_posts where title = 'Is labour-power a commodity?';
select t.fails($$insert into public.discussion_posts (course_id, title, body) values ((select id from public.courses where slug='political-economy-101'), '', 'x')$$,
  'a topic needs a title');
select t.fails($$insert into public.discussion_posts (course_id, title, body) values ((select id from public.courses where slug='other-course'), 'Hi', 'x')$$,
  'nobody posts in a course they are not in');
select t.as_user(:B);
select t.ok(t.n('select * from public.discussion_posts') = 1, 'another participant reads the topic');
insert into public.discussion_posts (course_id, parent_id, body, title)
select :C, id, 'A reply from Ben', 'ignored' from t.ids where name = 'topic';
select t.ok(t.n($$select * from public.discussion_posts p join t.ids i on i.name = 'topic' and p.topic_id = i.id and p.parent_id = i.id where p.title = '' and p.author_name = 'Ben'$$) = 1,
  'a participant replies to the topic');
insert into t.ids select 'reply', id from public.discussion_posts where body = 'A reply from Ben';
select t.ok(t.changed($$update public.discussion_posts set body = 'hacked' where title = 'Is labour-power a commodity?'$$) = 0,
  'a participant cannot edit someone else''s post');
select t.ok(t.changed($$update public.discussion_posts set removed_at = now() where title = 'Is labour-power a commodity?'$$) = 0,
  'a participant cannot remove someone else''s post');
select t.as_user(:F);
insert into public.discussion_posts (course_id, parent_id, body)
select :C, id, 'Facilitator answers Ben' from t.ids where name = 'reply';
select t.ok(t.n($$select * from public.discussion_posts p join t.ids i on i.name = 'topic' and p.topic_id = i.id where p.body = 'Facilitator answers Ben' and p.author_role = 'facilitator' and p.author_tag = 'JM'$$) = 1,
  'a facilitator replies to a reply, and it stays in the same topic');
select t.fails($$update public.discussion_posts set body = 'rewritten by staff' where body = 'A reply from Ben'$$,
  'a facilitator cannot rewrite a participant''s post');
select t.ok(t.changed($$update public.discussion_posts set pinned = true where title = 'Is labour-power a commodity?'$$) = 1
  and t.n('select * from public.discussion_posts where pinned') = 1, 'a facilitator pins a topic');
select t.as_user(:A);
select t.ok(t.changed($$update public.discussion_posts set body = 'Opening post, edited', pinned = false where title = 'Is labour-power a commodity?'$$) = 1
  and t.n($$select * from public.discussion_posts where body = 'Opening post, edited' and edited_at is not null and pinned$$) = 1,
  'the author edits their post (but cannot unpin it)');
select t.as_user(:F);
select t.ok(t.changed($$update public.discussion_posts set removed_at = now() where body = 'A reply from Ben'$$) = 1
  and t.n($$select * from public.discussion_posts where removed_by = 'staff' and body = '' and refs = '{}'::jsonb$$) = 1,
  'a facilitator removes a post; its text is gone and its place in the thread stays');
select t.as_user(:B);
select t.ok(t.changed($$update public.discussion_posts set body = 'back again' where removed_by = 'staff'$$) = 1
  and t.n($$select * from public.discussion_posts where removed_by = 'staff' and body = ''$$) = 1,
  'a removed post cannot be brought back by editing it');
select t.fails('delete from public.discussion_posts', 'nobody deletes posts outright from the page');
select t.as_user(:O);
select t.ok(t.n('select * from public.discussion_posts') = 0, 'someone still waiting for approval (and lead of another course) cannot read this course''s discussion');
------------------------------------------------------------------ course videos
select t.as_user(:F);
select t.ok(t.changed($$insert into public.course_videos (course_id, week_key, source, yt, status, parts, drive_file)
  values ((select id from public.courses where slug='political-economy-101'), 's1', 'youtube', 'ksGnXTivB5U', 'ready', '{forged}', 'forged')$$) = 1,
  'facilitator adds a YouTube video');
select t.ok(t.n($$select * from public.course_videos where yt = 'ksGnXTivB5U' and status = 'pending' and parts = '{}' and drive_file is null$$) = 1,
  'a new YouTube video waits for the worker, whatever the page sent');
select t.ok(t.changed($$insert into public.course_videos (course_id, week_key, source, title, parts, drive_file)
  values ((select id from public.courses where slug='political-economy-101'), 's1', 'upload', 'Our Talk', '{p1,p2}', 'f1')$$) = 1,
  'facilitator adds an uploaded video');
select t.ok(t.changed($$update public.course_videos set title = 'Renamed', parts = '{x}', status = 'ready' where yt = 'ksGnXTivB5U'$$) = 1, 'facilitator renames a video');
select t.ok(t.n($$select * from public.course_videos where title = 'Renamed' and status = 'pending' and parts = '{}'$$) = 1,
  'staff cannot mark a YouTube video ready or change its Drive parts');
select t.as_user(:A);
select t.ok(t.n('select * from public.course_videos') = 1, 'participant sees only the ready video');
select t.fails($$insert into public.course_videos (course_id, week_key, source, title, parts)
  values ((select id from public.courses where slug='political-economy-101'), 's1', 'upload', 'Mine', '{p}')$$,
  'participants cannot add videos');
select t.ok(t.changed($$delete from public.course_videos$$) = 0, 'participants cannot remove videos');
select t.as_user(:O);
select t.ok(t.n('select * from public.course_videos') = 0, 'a lead of another course cannot see them');
reset role;
set role service_role;
update public.course_videos set status = 'ready', parts = '{a,b}', drive_file = 'd' where yt = 'ksGnXTivB5U';
\echo '  ok: the server (service role) marks a downloaded video ready'
reset role;
set role authenticated;
select t.as_user(:A);
select t.ok(t.n('select * from public.course_videos') = 2, 'participant sees it once it is ready');
select t.as_user(:F);
select t.ok(t.changed($$delete from public.course_videos$$) = 2, 'facilitator removes videos');

------------------------------------------------------------------ shared annotation sets, questions and slide notes
select t.as_user(:A);
insert into public.shared_items (course_id, owner_id, week_key, kind, item_id, audience, data) values
  (:C, :A, 'pup-proto-s3', 'set', 'me', 'private', '{"set":{"id":"me","name":"My notes"},"anns":[{"id":"a1","c":"private note"}]}'),
  (:C, :A, 'pup-proto-s3', 'set', 'ask', 'staff', '{"set":{"id":"ask","ask":true},"anns":[{"id":"q1","c":"Why?","ask":{"st":"open","re":[]}}]}');
insert into public.shared_items (course_id, owner_id, week_key, kind, item_id, audience, editable, data) values
  (:C, :A, 'pup-proto-s3', 'set', 'grp', 'cohort', true, '{"set":{"id":"grp","name":"Group notes"},"anns":[{"id":"a2","c":"Ana''s note"}]}');
insert into public.shared_items (course_id, owner_id, week_key, kind, item_id, audience, recipients, data) values
  (:C, :A, 'pup-proto-s3', 'note', 'n1', 'people', array[:B]::uuid[], '{"id":"n1","text":"For Ben"}');
select t.ok(t.n($$select * from public.shared_items where data->'anns'->0->>'uid' = '00000000-0000-0000-0000-0000000000a1'$$) = 3,
  'each annotation records its author');
select t.as_user(:B);
select t.ok(t.n($$select * from public.shared_items where item_id = 'me'$$) = 0, 'Ben cannot see Ana''s private notes');
select t.ok(t.n($$select * from public.shared_items where item_id = 'ask'$$) = 0, 'Ben cannot see Ana''s questions for the facilitators');
select t.ok(t.n($$select * from public.shared_items where item_id = 'grp'$$) = 1, 'Ben sees a set Ana shared with the cohort');
select t.ok(t.n($$select * from public.shared_items where item_id = 'n1'$$) = 1, 'Ben sees a slide note Ana shared with him');
update public.shared_items set audience = 'private', editable = false,
  data = jsonb_set(data, '{anns}', (data->'anns') || '[{"id":"b1","c":"Ben adds"}]'::jsonb) where item_id = 'grp';
select t.ok(t.n($$select * from public.shared_items where item_id = 'grp' and audience = 'cohort' and editable
  and jsonb_array_length(data->'anns') = 2 and data->'anns'->1->>'uid' = '00000000-0000-0000-0000-0000000000b1'$$) = 1,
  'Ben adds his own note to an editable shared set, but cannot change who it is shared with');
update public.shared_items set data = jsonb_set(data, '{anns}', '[{"id":"a2","c":"Ben rewrote it","uid":"00000000-0000-0000-0000-0000000000a1"},{"id":"b1","c":"Ben adds","uid":"00000000-0000-0000-0000-0000000000b1"}]') where item_id = 'grp';
select t.ok(t.n($$select * from public.shared_items where item_id = 'grp' and data->'anns' @> '[{"id":"a2","c":"Ana''s note"}]'$$) = 1,
  'Ben cannot change or remove Ana''s notes in the set');
select t.ok(t.changed($$update public.shared_items set data = '{"id":"n1","text":"forged"}' where item_id = 'n1'$$) = 0,
  'Ben cannot change a slide note shared with him');
select t.ok(t.changed($$delete from public.shared_items where item_id = 'grp'$$) = 0, 'Ben cannot delete Ana''s set');
select t.as_user(:V);
select t.ok(t.n($$select * from public.shared_items where item_id = 'n1'$$) = 0, 'Vi cannot see a slide note shared only with Ben');
select t.as_user(:O);
select t.ok(t.n('select * from public.shared_items') = 0, 'a lead of another course sees none of it');
select t.as_user(:F);
select t.ok(t.n($$select * from public.shared_items where item_id = 'ask'$$) = 1, 'a facilitator sees Ana''s question');
select t.ok(t.n($$select * from public.shared_items where item_id in ('me', 'n1')$$) = 0,
  'a facilitator cannot see Ana''s private notes or a note shared only with Ben');
update public.shared_items set data = jsonb_set(data, '{anns,0,ask}', '{"st":"answered","re":[{"by":"f:JM","text":"Because of surplus value.","at":5}]}')
  || '{"set":{"id":"ask","ask":true,"name":"forged"}}'
  where item_id = 'ask';
select t.ok(t.n($$select * from public.shared_items where item_id = 'ask' and data->'anns'->0->'ask'->>'st' = 'answered'
  and data->'anns'->0->'ask'->'re'->0->>'text' = 'Because of surplus value.' and data->'anns'->0->>'c' = 'Why?' and not data->'set' ? 'name'$$) = 1,
  'a facilitator replies to a question, but cannot change it');
select t.as_user(:A);
-- Ana saves from an older copy: the reply stays, and her follow-up reopens the question.
update public.shared_items set data = jsonb_set(data, '{anns,0,ask}', '{"st":"open","re":[]}') where item_id = 'ask';
select t.ok(t.n($$select * from public.shared_items where item_id = 'ask' and data->'anns'->0->'ask'->>'st' = 'answered' and jsonb_array_length(data->'anns'->0->'ask'->'re') = 1$$) = 1,
  'a stale save keeps the facilitator''s reply');
update public.shared_items set data = jsonb_set(data, '{anns,0,ask}', '{"st":"open","re":[{"by":"p:You","text":"And then?","at":9}]}') where item_id = 'ask';
select t.ok(t.n($$select * from public.shared_items where item_id = 'ask' and data->'anns'->0->'ask'->>'st' = 'open' and jsonb_array_length(data->'anns'->0->'ask'->'re') = 2$$) = 1,
  'a follow-up reopens the question and keeps the reply');
update public.shared_items set data = jsonb_set(data, '{anns}', '[]') where item_id = 'grp';
select t.ok(t.n($$select * from public.shared_items where item_id = 'grp' and jsonb_array_length(data->'anns') = 1 and data->'anns'->0->>'id' = 'b1'$$) = 1,
  'Ana removes her own notes from the set; Ben''s stay');
select t.as_user(:L);
select t.ok(t.n('select * from public.shared_items') = 4, 'the course lead sees every set and every shared slide note');
select t.ok(t.changed($$update public.shared_items set audience = 'cohort' where item_id = 'me'$$) = 0
  or t.n($$select * from public.shared_items where item_id = 'me' and audience = 'private'$$) = 1,
  'the course lead cannot share someone else''s private notes');
select t.as_user(:A);
select t.ok(t.changed($$delete from public.shared_items where item_id = 'n1'$$) = 1, 'Ana takes back her slide note');

------------------------------------------------------------------ drive grants and anonymous
select t.as_user(:L);
select t.fails('select * from public.drive_grants', 'even the lead cannot read Drive grants (server only)');
select t.fails('select * from public.google_connection', 'even the lead cannot read the stored Google token (server only)');
select t.fails($$insert into public.google_connection (course_id, refresh_token) values ((select id from public.courses where slug='political-economy-101'), 'x')$$,
  'the lead cannot write the Google token directly (only the server can)');
select t.as_user(:A);
select t.fails('select * from public.google_connection', 'participant cannot read the stored Google token');
reset role;
select id as course_id from public.courses where slug = 'political-economy-101' \gset
set role service_role;
select count(*) >= 0 as service_role_reads_google_connection from public.google_connection;
insert into public.google_connection (course_id, refresh_token) values (:'course_id', 'x');
delete from public.google_connection;
\echo '  ok: the server (service role) can read and write the stored Google token'
select count(*) >= 0 as service_role_reads_tts_chunks from public.tts_chunks;
update public.tts_chunks set status = 'done', done_at = now() where status = 'pending';
\echo '  ok: the server (service role) can read waiting voice pieces and mark them made'
reset role;
set role authenticated;
reset role;
set role anon;
select t.fails('select * from public.courses', 'anonymous visitors get nothing');
reset role;

\echo 'ALL PRIVACY TESTS PASSED'
