---
name: verify
description: Prove an Every Tongue change works by running it, not by reading it. Use before opening or updating a PR that changes server, console, listener or API code. Not needed for docs-only changes.
---

# Verify an Every Tongue change

Passing tests are not the whole proof. Do every step that applies, then paste the results into the PR under "Proof".

## 1. The gate
```bash
cd server && npm run typecheck && npm test && npm run build; echo "exit=$?"
```
It must print `exit=0`.

## 2. Run the real app
- Start the app the way `server/DEPLOY.md` or `.claude/launch.json` describes, and open `/`, `/console`, `/listen` and `/remote` in a browser (Playwright or the T3 preview browser).
- Walk the flow the change touches as a user would: create a room, join from a listener page, change language, restart.
- Screenshot each screen you changed, before and after if it is a visual fix.

## 3. Try to break it
Use a sub-task or workflow to list edge cases, then try them: empty or odd input, doing the same thing twice, reloading mid-flow, two listeners at once, a dropped connection and reconnect, a phone-sized viewport.

## 4. UI changes
Check the changed screens against `DESIGN.md` and `PRODUCT.md`.

## 5. Report
In the PR, under "Proof":
- the commands you ran and their results,
- screenshots or a short recording,
- edge cases tried,
- **Not verified live:** anything this environment can't check (real audio in a live room, listener phones, TURN relay, Stripe end to end).
