-- The "google" edge function reads and writes google_connection with the
-- service role. This project doesn't grant new tables to service_role by
-- default, so grant it explicitly (signed-in users and anonymous visitors
-- still get nothing).
grant select, insert, update, delete on public.google_connection to service_role;
grant select, insert, update, delete on public.drive_grants to service_role;
