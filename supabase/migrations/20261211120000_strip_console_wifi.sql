-- Strip the venue wifi from every organization's stored console settings.
--
-- From 2026-10-26 the console synced `wifiSsid` and `wifiPassword` in
-- console_config.config, so the printed QR sheet could carry a code that joins
-- the guest network. The password sat in the row in plain text, on purpose,
-- because it was going to be printed on a wall anyway. The wifi code was
-- removed from the sheet on 2026-12-11 (Kyler's decision), and a credential
-- with no feature behind it should not stay in a table we hold.
--
-- WHAT IT TOUCHES: only rows whose config has either key, and only those two
-- keys. Every other setting in the blob is left exactly as it was. The
-- console_config_touch trigger bumps `updated_at` on each row changed, which is
-- what the console's conditional write expects: a console holding the old
-- stamp has its next write land on zero rows, re-reads the row and merges its
-- own pending edits over it (web/src/lib/account.ts, write/takeRemote).
--
-- SAFE WITH THE CODE ON main, which still reads and writes these keys. That
-- build treats an absent `wifiSsid` as "no opinion" and keeps whatever wifi the
-- browser already holds, so nothing breaks; but a console on that build that
-- still has a wifi in its browser will write it back into the row on its next
-- sync. Apply this AFTER the build that retires the keys is live: that build
-- deletes them from each browser on load and never sends them. Running it
-- again later is harmless, and clears anything a stale tab wrote back.

update public.console_config
   set config = config - 'wifiSsid' - 'wifiPassword'
 where config ?| array['wifiSsid', 'wifiPassword'];
