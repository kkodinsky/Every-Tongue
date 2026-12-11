# Getting an API key

The console does not include translation — it connects your sound desk to a
translation service, and that service bills whoever owns the key. So a church
brings its own key, and the money goes straight from the church to the
provider with nobody in between.

This takes about five minutes, once, and someone who has never used a
developer tool can do it. The key is a long string of characters that you
paste into the console's Settings once and never touch again.

## Which provider

Google — there is no choice to make. The console has run on Gemini Live Translate
alone since 2026-08-20. It speaks Estonian and runs two languages at once on
separate output channels; the OpenAI engine could do neither, which is why it was
removed.

## Google AI Studio

1. Go to **[aistudio.google.com/apikey](https://aistudio.google.com/apikey)**
2. Sign in with a Google account — the church's, not a person's, if you have
   one. Whoever owns this account owns the bill.
3. Click **Create API key**
4. Copy the key it shows you. You cannot see it again after you close the page,
   though you can always create another.
5. In the console: **Settings → Account & key → Add a key**, give it a name your
   team will recognise ("Church Google account"), and paste it in.

The key works immediately on Google's free tier, with no card required.

### Read this before you use the free tier for a service

**On the free tier, Google may use what you send to improve their products.**
For this console, what you send is the preacher's microphone. If your services
include pastoral content, prayer for named people, or anything a member would
not expect to leave the room, that matters — and it is a decision for whoever
is responsible for the congregation, not for the AV volunteer setting this up.

Attaching billing moves the project to the paid tier, where your content is not
used for training. Paid Live API usage runs roughly **$0.02 per minute** of
translation at the time of writing, so a 90-minute service is on the order of
**$2**. Check
[current pricing](https://ai.google.dev/gemini-api/docs/pricing) before you
budget — these numbers move.

The free tier is also rate-limited, which a real service can hit.

## Keeping the key safe

- The key lives in **that browser, on that laptop**, and goes straight from the
  console to the provider. Nothing about translation passes through this
  project's servers.
- By default it does not travel with your church account, so a second laptop
  needs its own copy. If you would rather it followed the account, **Settings →
  Account & key → Keys on other machines** asks you for a passphrase and the console
  encrypts the keys in your browser before anything is stored. The passphrase
  is never sent anywhere, so what the server holds is unreadable to it — and to
  us. That is also why there is no "forgot your passphrase" path: lose it and
  you paste the key again on the next laptop, which is exactly where you would
  have been without the backup.
- Anyone holding the key can spend on that account. Treat it like the church
  card: fine for the AV team, not for a group chat.
- If it leaks, delete it in the provider's dashboard and create another. That
  is the whole remedy, and it takes a minute.

## If a session refuses to start

The console's event log names the reason. The two common ones:

- **Your key was rejected (401)** — usually pasted with a character missing, or
  deleted in the provider's dashboard. Create a fresh one.
- **No API key selected** — a key is saved but none is chosen, or none is saved
  at all. Pick one in Settings → Account & key. Nothing runs without it: there is no
  shared key behind the empty selection, which is what this page is for.
