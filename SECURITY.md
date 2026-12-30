# Reporting a security problem

Please report it privately, not in a public issue or pull request.

Use GitHub's private reporting: on this repository, **Security → Report a
vulnerability**. That reaches the maintainer and nobody else.

Useful to include: what you did, what happened, and what you expected. For
`server/api/signal.ts`, which is unauthenticated by design, say which limit or
check you got around.

This is a small project and reports are read by one person. Expect a first
answer within a week.

## Scope

- The code in this repository.
- The hosted service at every-tongue.com. Please do not test against rooms
  that are in use: a room code belongs to a live service or event, and the
  people listening are a real audience. Use your own account and your own
  room.

Out of scope: volume-based denial of service, and findings that need a
compromised operator laptop.

## Threat model

What matters most:

- Live rooms and listener audio reach only people who have the room code. The
  code is not a strong secret: a permanent code is printed on a sign, and
  anyone who has read it can join.
- Paid entitlements are granted by `api/stripe-webhook.ts`, only on Stripe's
  signed event. The deliberate exceptions are the free trial in
  `api/gemini-token.ts` and the operator's manual SQL comps (`server/DEPLOY.md`).
- No secrets in the repository.

Trust boundaries:

- Browsers are untrusted. Listener phones hold no sign-in. `api/signal.ts` is
  unauthenticated on the phone side by design; on a claimed room a console's
  actions need the secret that claimed it, and a paired remote needs the
  pairing key.
- `api/signal.ts` rate-limits per IP address, and a whole venue shares one NAT
  address, so the limit is deliberately generous.
- Previews use Stripe test keys only. This is an operating rule, not a check in
  the code.

Accepted risks (details in the header of `server/api/signal.ts`):

- The unauthenticated signaling endpoint and the shared-NAT rate limit.
- Someone who read an unbound printed code can claim it while the church's
  console is not holding it, including after an outage mid-service, and answer
  phones with their own audio. A signed-in user can also bind an
  idle one and keep it until it is moved by hand.
- On an unclaimed room anyone can publish a language menu.
- A bound code can be taken while Supabase cannot answer, unless
  `SIGNAL_FAIL_CLOSED` is `true`.

Not a goal: login walls, captchas or extra approval steps in listener flows,
unless a risk above calls for one.
