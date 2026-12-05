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
