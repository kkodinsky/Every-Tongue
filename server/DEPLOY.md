# Deployment

- **Routes:** the landing page is the site root (`web/index.html`); the operator
  console is `web/console/index.html`, served at `/console`. The console being a
  directory means a bare `/console` has no trailing slash to resolve and would
  fall through to the landing page — the `rewrites` entry in `vercel.json` is
  what stops a volunteer typing the URL an operator read them over the phone and
  quietly getting the marketing site. `vercel.json` is schema-validated, so that
  file takes no comment keys; explanations live here.
- **Who may use the built-in provider keys.** The three token routes
  (`client-secret`, `speech-token`, `gemini-token`) mint credentials against
  *this deployment's* OpenAI / Gemini accounts, so the gate is now a
  church account plus `churches.uses_builtin_keys` — a column only the service
  role can write. Grant it with SQL for a church you intend to pay for; every
  other church gets `403 bring_your_own_key` and the console tells them to add
  their own key. Shared logic lives in `lib/churchAuth.ts` (outside `api/`,
  because each file there builds as its own function).
- **Retiring the passphrase.** `CONSOLE_PASSWORD` and `APP_BEARER_TOKEN` are
  still accepted, checked first and without a round trip, so a console that has
  not signed in behaves exactly as before. Once every console has signed in:
  `vercel env rm CONSOLE_PASSWORD production`, redeploy, and confirm a service
  starts. Keep `APP_BEARER_TOKEN` while any iOS build is still in use. Do not
  remove both in the same change as introducing sign-in — a live service should
  never depend on two migrations landing together.
- **Church accounts (optional):** set `VITE_SUPABASE_URL` and
  `VITE_SUPABASE_PUBLISHABLE_KEY` (Production) to switch accounts on. Unset,
  the console behaves exactly as it always has — local settings, operator
  passphrase — and the sign-in door never appears. These are build-time Vite
  variables, so changing them needs a redeploy, and both are safe to expose:
  every table the publishable key reaches is behind row-level security.
  Supabase project `church-live-translate` (`your-project-ref`, eu-north-1)
  lives in Kyler's **personal** Supabase org, never the Serve Funding one.
  Schema is `supabase/migrations/`; onboard a church with
  `server/scripts/new-church.mjs` and the `sb_secret_` key (never in the repo,
  never in Vercel).

- Vercel project: `church-translate-token` on Kyler's **personal** Vercel account (`your-account`, team `your-team`). Never the Serve Funding team.
- One deploy ships three things: the **landing page** at the site root, the **operator console** at `/console`, and the **token functions** under `api/`. `npm install` before deploying so the build has Vite.
- Local console dev: `npm run dev` (Vite on :5173; `/api/*` is proxied to the production token endpoint, so a valid operator token works locally).
- The CLI must be logged into the personal account to deploy (`vercel logout && vercel login`); the work account (`your-account`) is the usual login, so switch before redeploying and back after. The deployed function runs regardless of CLI login.
- Production endpoint: `https://church-translate-token-nine.vercel.app/api/client-secret`
- Env vars (Production): `OPENAI_API_KEY` and `GEMINI_API_KEY` (set by Kyler only, never in chat or the repo), plus `CONSOLE_PASSWORD` while the passphrase is still being retired. `APP_BEARER_TOKEN` was **removed 2026-08-17**: its value had been a literal in `AppConfig.swift` and was therefore in git history, which open-sourcing publishes — deleting the variable is what made the published copies inert. `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` can go with the Azure engine.
- A `Bearer` value is accepted if it is the passphrase, or a session token for a church whose `uses_builtin_keys` is true (see `lib/churchAuth.ts`). Empty env values are ignored, so an unset var can't authorize a blank `Bearer `.
- Request body (optional JSON): `{ "targetLanguage": "<code>" }` — the language the listener hears; one of the 13 gpt-realtime-translate outputs (en, es, pt, fr, de, it, ru, zh, ja, ko, hi, id, vi). Unknown → 400 `bad_target_language`; absent → English. The speaker's language is auto-detected and CANNOT be set: both `audio.input.language` and `audio.input.transcription.language` return `unknown_parameter` from OpenAI (verified 2026-07-19), so any `sourceLanguage` field is ignored.
- Abuse containment: Vercel Firewall limits `POST /api/client-secret` to 12 requests per five minutes per IP. Keep that rule enabled when changing the endpoint.
- `POST /api/signal` rate-limits itself in code (2400 requests per address per minute, fails open), rather than through a Firewall rule. The number has to be read next to the polling rates it governs — **an entire congregation is one address**, so a limit tuned for a single visitor would silence listener audio for a whole church. Do not lower it without re-reading the arithmetic in `api/signal.ts`.
- **Root Directory must be `server`** (Vercel → Settings → Build & Deployment).
  The app is not at the repo root, and CLI deploys run from `server/` made that
  implicit. Connecting the Git integration on 2026-08-03 introduced a second
  deploy path that built the repo root instead, found no `package.json`, produced
  an empty output, and took production to a 404. Git deploys need the folder
  declared; CLI deploys never did.
- Merging to `main` now deploys production automatically. A push that fails to
  build can leave the `-nine` alias pointing at a broken deployment even after a
  rollback — re-point it with
  `vercel alias set <deployment-url> church-translate-token-nine.vercel.app`.
- Manual redeploy: `cd server && vercel deploy --prod --scope your-team`
- **Never put a credential in a source file.** `AppConfig.swift` held one, so it is in the history of a public repository for good; the only remedy was deleting the variable it authenticated against. Secrets belong in Vercel env vars, in the gitignored `server/.env.local`, or in a run scheme's environment.
