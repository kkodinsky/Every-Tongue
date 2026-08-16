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
  *this deployment's* OpenAI / Azure / Gemini accounts, so the gate is now a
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
- The project now ships two things in one deploy: the **operator console** (static Vite build from `web/`, served at the site root — see `vercel.json`) and the **token function** (`api/client-secret`). `npm install` before deploying so the build has Vite.
- Local console dev: `npm run dev` (Vite on :5173; `/api/*` is proxied to the production token endpoint, so a valid operator token works locally).
- The CLI must be logged into the personal account to deploy (`vercel logout && vercel login`); the work account (`your-account`) is the usual login, so switch before redeploying and back after. The deployed function runs regardless of CLI login.
- Production endpoint: `https://church-translate-token-nine.vercel.app/api/client-secret`
- Env vars (Production): `OPENAI_API_KEY` (set by Kyler only, never in chat/repo), `APP_BEARER_TOKEN` (value in gitignored `server/.env.local`, mirrored in the app's `Sources/Translation/AppConfig.swift`), `CONSOLE_PASSWORD` (the human passphrase typed into the web operator console).
- The endpoint accepts **either** credential as the `Bearer` value: `APP_BEARER_TOKEN` (iOS app) or `CONSOLE_PASSWORD` (web console). Adding/rotating the console passphrase never affects the iOS app. Empty env values are ignored (so an unset var can't authorize a blank `Bearer `). Change the console passphrase with `vercel env rm CONSOLE_PASSWORD production` + `vercel env add`, redeploy, and have operators re-enter it (Change operator token in the console).
- Request body (optional JSON): `{ "targetLanguage": "<code>" }` — the language the listener hears; one of the 13 gpt-realtime-translate outputs (en, es, pt, fr, de, it, ru, zh, ja, ko, hi, id, vi). Unknown → 400 `bad_target_language`; absent → English. The speaker's language is auto-detected and CANNOT be set: both `audio.input.language` and `audio.input.transcription.language` return `unknown_parameter` from OpenAI (verified 2026-07-19), so any `sourceLanguage` field is ignored.
- Abuse containment: Vercel Firewall limits `POST /api/client-secret` to 12 requests per five minutes per IP. Keep that rule enabled when changing the endpoint.
- The bearer token is only an interim app credential: anyone who can extract a production build can recover it. Replace it with App Attest-backed server verification before wider distribution. The web console never embeds the token — the operator pastes it once and it lives in that browser's localStorage.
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
- Rotate the app token: generate a new value (`openssl rand -hex 32`), `vercel env rm APP_BEARER_TOKEN production` + `vercel env add`, update `AppConfig.swift`, redeploy, and re-enter the token on the church computer's console (Change operator token).
