-- Remove the Visitor role. The course now has three roles: Participant,
-- Facilitator and Course Lead.
--
-- PostgreSQL can't drop a value from an enum type that columns already use,
-- so 'visitor' stays in public.member_role, but no member or invitation can
-- hold it any more: anyone who had it becomes a participant, and check
-- constraints refuse it from now on.

update public.course_members set role = 'participant' where role = 'visitor';
update public.invitations    set role = 'participant' where role = 'visitor';

alter table public.course_members
  add constraint course_members_no_visitor check (role <> 'visitor');
alter table public.invitations
  add constraint invitations_no_visitor check (role <> 'visitor');

comment on type public.member_role is
  'participant, facilitator or lead (the Course Lead). The old visitor value is unused and refused by check constraints.';
