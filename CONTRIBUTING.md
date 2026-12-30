# Contributing to Every Tongue

Issues and pull requests are welcome. This is a small project used live during
services and events, so changes are judged on whether they keep a running room
reliable and legible.

## Running locally

Requires **Node.js 22** and npm (matching `.github/workflows/ci.yml`), and
**Chrome or Edge** for the console.

### Development server

```bash
cd server
npm install
npm run dev
```

Serves `/` (landing), `/console`, `/listen`, and `/remote` on
`http://localhost:5173`. Add a Google AI Studio key in Settings → Account & key to
translate to local outputs. `/api/*` is not served by `npm run dev` unless
`VITE_DEV_API_TARGET` in `server/.env.local` points at a local `vercel dev`.

### Full local stack (self-host server)

```bash
cd server
npm install
npm run selfhost
```

Builds the pages and runs `server/selfhost/serve.ts` on
`http://localhost:8080` with the in-memory signalling store — no Vercel, Redis,
or Supabase required. See [`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md) for
tunnel, Docker, and relay options.

## Comparing translation models

`server/bench/` is a benchmark for the live translate models: it plays
recordings with known translations to each model in real time, scores the
result, and says whether a difference between two models is larger than the
noise. It is a developer tool and is not deployed. Start with
[`server/bench/README.md`](server/bench/README.md); `npm run bench -- help`
from `server/` lists the commands.

## Before opening a pull request

Run the gate from the repository root and confirm it passes:

```bash
cd server && npm install && npm run typecheck && npm test && npm run build
```

CI (`.github/workflows/ci.yml`) runs those same checks.

- **UI or visual changes:** read [`DESIGN.md`](DESIGN.md) and
  [`PRODUCT.md`](PRODUCT.md) first. Fonts, palette, spacing, motion, and
  per-surface rules are specified there; do not deviate without discussing it in
  the issue or PR.
- **Comments:** comments in this codebase explain *why*, especially around live
  audio quirks and rate limits. If your change invalidates a comment, update it.
- **Database migrations:** put new migrations in `supabase/migrations/` and
  write them so the code already running on `main` keeps working (add columns
  and functions; do not drop or rename what `main` still reads). State in the PR
  description whether each migration must be applied before merging or is safe
  in either order.
- **Signalling rate limits (`server/api/signal.ts`):** read its header comment
  before changing any limit or polling interval — an entire congregation shares
  one IP address.
- **Live audio and external services:** note in the PR description anything you
  could not verify live (mic capture, Gemini Live in a real room, listener
  phones, TURN relay off Wi-Fi, Stripe end-to-end).

## Security

Report security problems privately through GitHub's private vulnerability
reporting, as [`SECURITY.md`](SECURITY.md) describes — never in a public issue
or pull request.

## Licence

Every Tongue is licensed under the GNU Affero General Public License, version 3
only ([`AGPL-3.0-only`](LICENSE)). Contributions are accepted under the same
licence.
