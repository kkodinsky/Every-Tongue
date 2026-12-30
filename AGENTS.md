# Every Tongue

## Architecture & layout

- `server/web/` — Vite + TypeScript (no framework) static app with four surfaces:
  `/` (landing), `/console` (Chrome/Edge operator console), `/listen` (listener
  phones), and `/remote` (paired remote).
- `server/web/src/lib/` — pure, unit-tested protocol, audio, and state modules
  (`geminiLive.ts`, `geminiModels.ts`, `noiseGate.ts`, `signaling.ts`,
  `consoleView.ts`, `consoleConfig.ts`, etc.).
- `server/web/src/channel/` — Web Audio capture/routing, Gemini Live WebSocket
  engine, and WebRTC broadcast.
- `server/api/` — standalone Vercel serverless functions (`signal.ts`,
  `gemini-token.ts`, `billing.ts`, `stripe-webhook.ts`). Each file under `api/`
  deploys as its own unbundled ESM function. Keep every helper inlined in the
  file: no shared modules inside `api/`, and no relative imports from outside
  it either (`../web/src/lib/geminiModels` took `/api/gemini-token` down with
  ERR_MODULE_NOT_FOUND; a test in `gemini-token.test.ts` now fails on any
  relative import under `api/`).
- `server/selfhost/` — standalone Node 22 server (`npm run selfhost`) with
  in-memory signalling for local or Docker self-hosting without Vercel, Redis,
  or Supabase.
- `supabase/` — Postgres migrations (`supabase/migrations/`), auth email
  templates (`supabase/templates/`), and `config.toml`.
- `docs/` — self-hosting guide, operator notes, and testing guides.

## Design system

Always read `DESIGN.md` and `PRODUCT.md` before making any visual or UI
decision. Fonts, colors, spacing, motion, and per-surface rules ("The Living
Word", Ember) are defined there — do not deviate without explicit approval, and
flag any code that doesn't match it during QA or review.

## Live-service & deploy safety

Churches and events use this live, during services, from a printed QR code. A
bad deploy reaches a live room. `server/DEPLOY.md` has the full reasoning;
these rules apply to every session, local or cloud.

**Branches & PRs.** Merging to `main` may auto-deploy straight to production
(for example, on a hosted deployment like `every-tongue.com`). So:

- Work on a branch and open a pull request. Never push directly to `main`.
- Never merge a pull request without explicit human approval on that PR in the
  conversation. A passing review or green CI is not approval.

**Try it on the testing site first.** `https://test.every-tongue.com` is the
same code with its own accounts, database and room store, deployed from the
`staging` branch. Anything a person can see or hear, and every migration, goes
there before its pull request is merged to `main`:

- Pull requests still go from a feature branch to `main`. To try one, merge its
  branch into `staging` and push. That needs no approval: no church uses it.
- Never merge `staging` itself into `main`. It holds work nobody has approved.
- Never give the testing site a production credential or production data, and
  never point it at the production database or room store.
- `server/DEPLOY.md`, "The testing site", has the setup and the commands.

**Database migrations.** Migrations reach production only with explicit
approval, and before any code that needs them is merged:

- New migrations go in `supabase/migrations/`, written so the code already
  running on `main` keeps working (add columns and functions; don't drop or
  rename what `main` still reads).
- Apply it to the testing database first and try the code against it. That
  needs no approval, and only in the form `server/DEPLOY.md` gives ("The testing
  site"), which names the testing project's ref. Never use a bare `--remote` or
  `supabase link` for it: a checkout here may be linked to production.
- Applying a migration to the production database is a separate step requiring
  explicit approval. When the code depends on it, apply it *before* the PR is
  merged (`server/DEPLOY.md` notes which migrations are safe in either order).
- In the PR description, list each migration and say whether it must be
  applied before merging or is safe in either order.
- Never run `supabase config push`. It overwrites the hosted project's entire
  auth config with `supabase/config.toml` (see `server/DEPLOY.md`, "Two things
  to know before touching this").
- Keep two auth settings unchanged across the dashboard, the API, and
  `config.toml`: signup confirmations stay **on** (stops trial farming when
  trials are enabled), and the Redirect URLs allow list keeps
  `<origin>/console` (for example `https://every-tongue.com/console`) exact,
  with no trailing slash (password resets depend on it).

**Hosting & infrastructure.** Don't run hosting or deploy commands (`vercel
deploy`, `vercel env`, `vercel alias`, domain or project-setting changes) from a
session unless explicitly asked. If one is needed, write the command in the PR
or reply for an operator to run. Settings that have taken production down
before:

- **Root Directory** must stay `server`.
- **Deployment Protection** must stay off for Production, or every listener
  hits a hosting login wall.

**Keys and billing.**

- Never put a credential in a source file, test, fixture, or doc. Secrets live
  in host env vars or the gitignored `server/.env.local`.
- Stripe: test keys (`sk_test_…`) on previews only. Never use, request, or
  write down a live key. Never create, refund, or cancel anything in a live
  Stripe account.
- `api/stripe-webhook.ts` is the only code that grants paid entitlements
  (plans, passes, hours), and only on Stripe's signed event. Don't add another
  path that grants paid entitlements. Leave the deliberate free-trial grant in
  `api/gemini-token.ts` and the manual SQL comp and grant queries in
  `server/DEPLOY.md`.

**Load-bearing limits.** `api/signal.ts` is deliberately unauthenticated and
rate-limits per IP address, and an entire venue or congregation shares one NAT
address. Read its header comment and arithmetic before changing any limit or
polling rate.

## Before opening a PR

Run the gate from the repository root and say in the PR that it passed:

```
cd server && npm install && npm run typecheck && npm test && npm run build
```

Commit and push as you go on long tasks; a cloud sandbox can lose uncommitted
work.

- Before opening or updating a PR, run the `verify` skill (`.claude/skills/verify/SKILL.md`, also in `.agents/skills/verify/`) and put its results in the PR under "Proof".

## What a session can't verify

Say so in the PR rather than claiming it was checked:

- Anything with live audio or translation in a real room (mic, Gemini Live,
  listener phones, the TURN relay off Wi-Fi).
- The two-account check in `server/DEPLOY.md` (needs two signed-in accounts on
  a hosted deployment).
- Stripe end to end, until test keys are set on a preview.

Local-only or maintainer-specific overrides (such as account names or local ops
notes) belong in gitignored `AGENTS.local.md` or `CLAUDE.local.md`.
