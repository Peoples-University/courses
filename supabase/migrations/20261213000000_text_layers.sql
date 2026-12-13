-- Text layers: corrections laid on top of each reading's raw PDF conversion.
--
-- The app keeps them in course_content under two keys:
--   'pup-proto-layers'     the layers in force (every member reads them, so the
--                          readings show corrected text)
--   'pup-proto-layerreqs'  facilitators' requests to add, edit, remove or restore
--                          a layer (staff write, like other shared content)
-- Only the course lead decides which layers are in force, so only the course
-- lead (or a site admin creating a course from a copy) may write the first key.
-- Facilitators' writes to it are refused here, not just hidden in the app.

create or replace function public.layers_lead_only() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  k text := coalesce(new.key, old.key);
  c uuid := coalesce(new.course_id, old.course_id);
begin
  if k = 'pup-proto-layers'
     and auth.uid() is not null
     and not (public.is_lead(c) or public.is_site_admin()) then
    raise exception 'Only the course lead can change the text layers in force'
      using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists course_content_layers_lead_only on public.course_content;
create trigger course_content_layers_lead_only
  before insert or update or delete on public.course_content
  for each row execute function public.layers_lead_only();
