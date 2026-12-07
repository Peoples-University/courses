-- The first course. More courses can be added later with their own rows.
insert into public.courses (slug, title)
values ('political-economy-101', 'Political Economy 101')
on conflict (slug) do nothing;
