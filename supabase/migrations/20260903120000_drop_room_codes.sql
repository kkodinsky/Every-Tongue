-- Drop room_codes: it was never wired up.
--
-- The table came in with the church accounts (20260816124258) to claim
-- permanent room codes, so two churches could not silently land on the same
-- one. Nothing ever read or wrote it. The console has no claim step, the only
-- policy was a read, and the onboarding script (server/scripts/new-church.mjs)
-- never touched it. Every permanent code set in Settings since then was
-- enforced by nothing; the table only looked like protection.
--
-- The protection now lives where the rooms actually exist. Rooms are a
-- namespace on /api/signal, backed by Redis, and that layer is where a claim
-- can be checked at the moment a console opens a room. A Postgres table cannot
-- do that job: a claim here is consulted by nobody when it matters, and the
-- signalling function must work for a church that never signed in.
--
-- Dropping the table takes its index, its RLS flag and its policy with it;
-- they are spelled out so this file says what went. There is no data to carry
-- across, because there was never a row.

drop policy if exists room_codes_read_own on public.room_codes;
drop index if exists public.room_codes_church_id_idx;
drop table if exists public.room_codes;
