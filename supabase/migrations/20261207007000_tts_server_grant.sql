-- The "Make reading voices" workflow reads waiting pieces and marks them made
-- as the service role. This project doesn't grant new tables to service_role
-- by default, so grant it here.
grant select, update on public.tts_chunks to service_role;
