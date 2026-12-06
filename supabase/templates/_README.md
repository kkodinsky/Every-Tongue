# Account email templates

The four transactional emails a church operator can receive. The footer link
is `{{ .SiteURL }}`, so it follows the auth site URL. Supabase renders them;
`supabase/config.toml` points at
them by path and carries their subject lines.

## Why these exist at all

Supabase's defaults are unstyled, unsigned, and sent from
`noreply@mail.app.supabase.io` — an address with no relationship to the domain
the recipient just signed up on. Two consequences, and the second is the one
that matters: they look like phishing, and they *get filtered like* phishing.
An operator who never receives the password reset cannot get into the console,
and the failure is invisible from our side.

## The rules these follow, and why

Email is not the web. Every rule below is a workaround for a real client:

- **Tables for layout, not flexbox or grid.** Outlook on Windows renders
  through Word, which has no support for either.
- **Inline styles on every element.** Gmail strips `<style>` blocks in some
  contexts, most reliably in the mobile apps.
- **No webfonts.** `/fonts/fonts.css` is unreachable here, so Piazzolla's role
  falls to a Georgia-led serif stack and Golos Text's to a system sans. The
  register survives — serif for the sentence that speaks, sans for the
  instruction — even though the exact faces do not.
- **No images.** Most clients block remote images by default, so an email whose
  meaning depends on one arrives meaningless. The mark here is set in type.
- **The link is also written out as text.** Clients mangle long links, and some
  recipients forward a screenshot rather than the mail. A visible URL survives
  both.
- **Paper palette only** (DESIGN.md § Color): ground `#fbf7ee`, surface
  `#fffdf6`, ink `#201c16`, muted `#7a7263`, hairline `#e6dcc7`, and
  `--flame-strong` `#c9451f` for the one filled control — the same value the
  console uses for white-on-fill, chosen there because `#e4572e` under white is
  3.68:1 and fails the 4.5 this project holds to.
- **Dark mode is left to the client.** Gmail and Outlook recolour dark-mode
  mail regardless of what the CSS says, and a `prefers-color-scheme` block that
  half-applies is worse than a light email inverted cleanly. The palette is
  chosen so that automatic inversion stays legible.

## Which of these the console can actually send

**`recovery.html` and `confirmation.html` — yes.** "Forgot your password?" on
the sign-in door sends `recovery.html` (added 2026-08-20), and creating an
account sends `confirmation.html` (signup confirmations are on since
2026-11-08). These are the two to test against.

**The other two — not from the console.** There is no invite or change-email
flow in the UI. An admin can still send an invite or a reset from the Supabase
dashboard, and those use these templates. So they are worth keeping correct,
but nothing in the app reaches them.

They were all written before any of the flows existed, deliberately: the
deliverability fix had to happen regardless, and adding a reset flow first and
discovering its email looked like phishing is the worse order.

## Editing them

Supabase interpolates Go template variables: `{{ .ConfirmationURL }}`,
`{{ .Token }}`, `{{ .SiteURL }}`, `{{ .Email }}`. Keep them exactly as spelled
— a typo does not error, it renders empty, and the email ships with a dead
button.

Changing a subject line means editing `config.toml`, not these files.
