# Getting an API key

The console does not include translation — it connects your sound desk to a
translation service, and that service bills whoever owns the key. So a church
brings its own key, and the money goes straight from the church to the
provider with nobody in between.

This takes about five minutes, once, and someone who has never used a
developer tool can do it. The key is a long string of characters that you
paste into the console's Settings once and never touch again.

## Which provider

**Gemini** is the easier one to start with and the one this church uses. It
speaks Estonian, and it can run two languages at the same time on separate
output channels.

**OpenAI** sounds slightly more natural and responds faster, but it cannot
speak Estonian at all and does one language at a time. It also requires
billing set up before a key will work.

If you are unsure, start with Gemini.

## Gemini

1. Go to **[aistudio.google.com/apikey](https://aistudio.google.com/apikey)**
2. Sign in with a Google account — the church's, not a person's, if you have
   one. Whoever owns this account owns the bill.
3. Click **Create API key**
4. Copy the key it shows you. You cannot see it again after you close the page,
   though you can always create another.
5. In the console: **Settings → API key → Add a key**, give it a name your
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

## OpenAI

1. Go to **[platform.openai.com/api-keys](https://platform.openai.com/api-keys)**
2. Sign in, and add a payment method under **Billing** — OpenAI keys do not
   work at all until the account has credit.
3. Click **Create new secret key**, and copy it. You cannot see it again.
4. In the console: **Settings → API key → Add a key**, name it, paste it in.

OpenAI has no free tier for this. Set a monthly spend limit while you are in
the billing settings — it is the simplest protection against a session left
running.

## Keeping the key safe

- The key lives in **that browser, on that laptop**, and is never sent to this
  project's servers. It goes straight from the console to the provider.
- It does not travel with your church account. A second laptop needs its own
  copy — deliberately, so a key cannot spread further than someone intended.
- Anyone holding the key can spend on that account. Treat it like the church
  card: fine for the AV team, not for a group chat.
- If it leaks, delete it in the provider's dashboard and create another. That
  is the whole remedy, and it takes a minute.

## If a session refuses to start

The console's event log names the reason. The two common ones:

- **Your key was rejected (401)** — usually pasted with a character missing, or
  deleted in the provider's dashboard. Create a fresh one.
- **No API key selected** — a key is saved but none is chosen, or none is saved
  at all. Pick one in Settings → API key. Nothing runs without it: there is no
  shared key behind the empty selection, which is what this page is for.
