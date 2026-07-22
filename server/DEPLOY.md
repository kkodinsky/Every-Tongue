# Deployment

- Vercel project: `church-translate-token` on Kyler's **personal** Vercel account (`your-account`, team `your-team`). Never the Serve Funding team.
- The project now ships two things in one deploy: the **operator console** (static Vite build from `web/`, served at the site root — see `vercel.json`) and the **token function** (`api/client-secret`). `npm install` before deploying so the build has Vite.
- Local console dev: `npm run dev` (Vite on :5173; `/api/*` is proxied to the production token endpoint, so a valid operator token works locally).
- The CLI must be logged into the personal account to deploy (`vercel logout && vercel login`); the work account (`your-account`) is the usual login, so switch before redeploying and back after. The deployed function runs regardless of CLI login.
- Production endpoint: `https://church-translate-token-nine.vercel.app/api/client-secret`
- Env vars (Production): `OPENAI_API_KEY` (set by Kyler only, never in chat/repo), `APP_BEARER_TOKEN` (value in gitignored `server/.env.local`, mirrored in the app's `Sources/Translation/AppConfig.swift`).
- Request body (optional JSON): `{ "targetLanguage": "<code>" }` — the language the listener hears; one of the 13 gpt-realtime-translate outputs (en, es, pt, fr, de, it, ru, zh, ja, ko, hi, id, vi). Unknown → 400 `bad_target_language`; absent → English. The speaker's language is auto-detected and CANNOT be set: both `audio.input.language` and `audio.input.transcription.language` return `unknown_parameter` from OpenAI (verified 2026-07-19), so any `sourceLanguage` field is ignored.
- Abuse containment: Vercel Firewall limits `POST /api/client-secret` to 12 requests per five minutes per IP. Keep that rule enabled when changing the endpoint.
- The bearer token is only an interim app credential: anyone who can extract a production build can recover it. Replace it with App Attest-backed server verification before wider distribution. The web console never embeds the token — the operator pastes it once and it lives in that browser's localStorage.
- Redeploy: `cd server && vercel deploy --prod --scope your-team`
- Rotate the app token: generate a new value (`openssl rand -hex 32`), `vercel env rm APP_BEARER_TOKEN production` + `vercel env add`, update `AppConfig.swift`, redeploy, and re-enter the token on the church computer's console (Change operator token).
