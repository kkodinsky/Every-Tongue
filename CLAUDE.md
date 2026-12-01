# ChurchLiveTranslate (Every Tongue)

## Design system

Always read DESIGN.md before making any visual or UI decision. Fonts,
colors, spacing, motion, and per-surface rules ("The Living Word", Ember)
are defined there — do not deviate without explicit user approval, and flag
any code that doesn't match it during QA or review.

## Deploy rules

Churches use this live, during services, from a printed QR code. A bad deploy
reaches a congregation on Sunday. `server/DEPLOY.md` has the full reasoning;
these are the rules that apply to every session, local or cloud.

**Merging to `main` is a production deploy.** Vercel builds `main` straight to
`every-tongue.com`. So:

- Work on a branch and open a pull request. Never push to `main`.
- Never merge a pull request without Kyler's explicit OK on that PR in the
  conversation. A passing review or green CI is not that OK.

**Migrations reach production only with Kyler's OK, and before any code that
needs them is merged.**

- New migrations go in `supabase/migrations/`, written so the code already
  running keeps working (add columns and functions; don't drop or rename what
  `main` still reads).
- Applying a migration to the hosted project is its own step, done or approved
  by Kyler. When the code depends on it, apply it *before* the PR is merged:
  billing in the other order refused every console its phone room (`no_plan`)
  until the migration landed, and room codes ran unprotected. Some migrations
  are safe in either order (DEPLOY.md says so per feature, e.g. the event
  log); say which in the PR.
- In the PR description, list each migration and say whether it must be
  applied before merging.
- Never run `supabase config push`. It overwrites the hosted project's entire
  auth config with `supabase/config.toml` (see DEPLOY.md, "Two things to know
  before touching this").
- Two auth settings must not change, from the dashboard, the API or
  `config.toml`: signup confirmations stay **on** (a confirmed email is what
  stops trial farming), and the Redirect URLs allow list keeps
  `https://every-tongue.com/console` exactly, with no trailing slash
  (password resets depend on it).

**Don't change hosting from a session.** No `vercel deploy`, `vercel env`,
`vercel alias`, domain or project-setting changes unless Kyler asks for that
specific change. If one is needed, write the command in the PR or reply for
him to run. The settings that have taken production down before:

- Root Directory must stay `server`.
- Deployment Protection must stay off for Production, or every congregant
  hits a Vercel login.
- The project lives on Kyler's personal Vercel account, never the Serve
  Funding team.

**Keys and money.**

- Never put a credential in a source file, test, fixture or doc. Secrets live
  in Vercel env vars or the gitignored `server/.env.local`.
- Stripe: test keys (`sk_test_…`) on previews only. Never use, request, or
  write down a live key. Never create, refund or cancel anything in a live
  Stripe account.
- `api/stripe-webhook.ts` is the only code that grants what someone paid for
  (plans, passes, hours), and only on Stripe's signed event. Don't add another
  path that grants paid entitlements. The free trial grant in
  `api/gemini-token.ts` and the by-hand comps and grants in DEPLOY.md
  ("By hand") are deliberate; leave them.

**Load-bearing limits.** `api/signal.ts` is deliberately unauthenticated and
rate-limits per address, and a whole congregation is one address. Read its
header comment and the arithmetic before changing any limit or polling rate.

## Before opening a PR

Run the gate from the repository root and say in the PR that it passed:

```
cd server && npm install && npm run typecheck && npm test && npm run build
```

Commit and push as you go on long tasks; a cloud sandbox can lose uncommitted
work.

## What a session can't verify

Say so in the PR rather than claiming it was checked:

- Anything with live audio or translation in a real room (mic, Gemini Live,
  listener phones, the TURN relay off Wi-Fi).
- The two-account check in `server/DEPLOY.md` (needs two signed-in accounts on
  production).
- Stripe end to end, until test keys are set on a preview.
