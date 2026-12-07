-- The first Course Lead. They get the lead role the first time they sign in;
-- from then on they invite and approve everyone else in the app.
insert into public.invitations (course_id, email, role)
select id, 'peoplesuniversity@sfpirg.ca', 'lead'
from public.courses where slug = 'political-economy-101'
on conflict (course_id, email) do nothing;
