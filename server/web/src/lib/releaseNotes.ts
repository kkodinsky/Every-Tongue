/// What changed in the console, written for the person operating it.
///
/// The church's desk is not run by the person who built this, and it is
/// sometimes not the same person two weeks running (PRODUCT.md). So a feature
/// that shipped on Sunday is invisible by the following Sunday: nobody
/// announced it, the release lives in a commit log nobody at a sound desk
/// reads, and the operator's only way to discover a new warning line is to
/// trigger the fault it warns about.
///
/// Hand-written, deliberately. Generating these from git history would produce
/// this project's commit messages, which are essays addressed to whoever next
/// edits the code — the wrong register, the wrong audience, and full of names
/// (`inputDelta`, `planReconnect`) that mean nothing in a booth. An entry here
/// is a sentence about what the operator can now do or now see.
///
/// Newest first. `date` is ISO so it sorts and compares as a string; `seen`
/// tracking in settings stores exactly this value, so entries must never be
/// reordered or back-dated once shipped.
export interface ReleaseNote {
  /// The console's version as of this release. The app does not carry a
  /// version anywhere else, deliberately: a number in a constant somewhere and
  /// a list of notes somewhere else drift apart on the first release anyone is
  /// in a hurry for, and the drift is invisible until an operator reads a
  /// version that describes a console they are not running. Shipping a note IS
  /// shipping a version.
  ///
  /// The app predates its own numbering; it ran in a church for months before
  /// anything called it 1.0. This is the first release that announces itself,
  /// so it is the first one with a number.
  version: string;
  date: string;
  title: string;
  lines: string[];
}

export const RELEASE_NOTES: readonly ReleaseNote[] = [
  {
    version: "1.9",
    date: "2026-12-27",
    title: "Save a transcript, and see which model was used",
    lines: [
      "Settings has a new section, Transcripts. Turn on Save transcripts and each session keeps what the translator heard beside what it said in each language, so a translation somebody questions can be checked afterwards. It is off until you turn it on.",
      "Transcripts are text only and stay in this browser on this laptop for 90 days. Download one as a text file, or delete it, in the same place. While one is being saved, the Live screen says so above the captions. Tell the people who speak that you are keeping it.",
      "You can also choose to share transcripts with the team that runs this service, to improve translation. It is a second switch, for your whole organization, and it is off until somebody turns it on. Only turn it on if the people who speak have agreed. Turning it off deletes everything that was sent.",
      "The event log now names the translation model each language ran on, so past sessions on different models can be compared.",
    ],
  },
  {
    version: "1.8",
    date: "2026-12-11",
    title: "Phones always on, any number of languages, and a simpler Settings",
    lines: [
      "Phones are always on. Every Go Live opens the phone room. To keep phones off for one service, press Close room on the Listeners card; it opens again at the next Go Live.",
      "Languages are a list. Add another language for each group in the room, or remove one. Each language is its own billed session, and Settings suggests how many this computer should run at once.",
      "Let phones choose any language replaces the number of languages started on request. Each language a phone picks is another billed session, so it is off until you turn it on. If phones were on here before and the number was not 0, it stays on, and never allows more at once than before: the number you had set, or 2 if you never changed it.",
      "Remote control is always on. The pairing code in Settings is blurred until you click it, and it hides itself again after a few seconds. A paired phone or tablet needs reloading once after this update.",
      "The interpreter switch and the wifi code on the printed sheet are gone. The sheet carries the room code alone, and the console still warns when an interpreter's voice reaches the input.",
    ],
  },
  {
    version: "1.7",
    date: "2026-11-24",
    title: "The event log is kept after the service",
    lines: [
      "The event log used to be the last 50 lines on this laptop, and a reload emptied it. Every line is now also kept with your organization's account for 90 days, so what happened in a service can still be read the week after.",
      "Under the event log on the Live screen, Past sessions lists the sessions your organization has run. Press one to read its log; Live log brings back the one being written now.",
      "The log holds what the console already showed you: language names, audio device names, room codes, connection states and error messages. It never holds captions, audio, or your API key. If the laptop is offline, the lines wait on it and are sent the next time the console is open and signed in.",
      "Clear still empties the log on screen. It does not remove what has been kept.",
    ],
  },
  {
    version: "1.6",
    // Written on the 22nd, the day 1.5 shipped, and dated the day after: the
    // unread dot compares dates, and a second note on one date would never
    // light it on a console that had read the first.
    date: "2026-11-23",
    title: "Restart asks before it uses included time",
    lines: [
      "On included time, restarting a language can use up to 10 minutes of it. So Restart now asks first: it changes to Use 10 min?, and a second press within a few seconds restarts that language. Leave it alone and it goes back to Restart. With less than 10 minutes left it shows what is left. With none left it asks Stop it?, because a restart then stops that language unless time has been added (or Retry? on a language that has already stopped).",
      "On your own Google key nothing changes: a restart costs nothing extra and happens on the first press.",
    ],
  },
  {
    version: "1.5",
    date: "2026-11-22",
    title: "Restart one language, and a captions window that holds still",
    lines: [
      "Each language on the Live screen now has its own Restart. If one language stops while the others carry on, press Restart on that language: it reconnects by itself, and the others keep translating. Phones on that language stay connected. It opens a new session with the translator; if the language is still silent afterwards, check the audio output.",
      "On included time, restarting a language may use a new slice of it, and the event log says so when you press it. If your included time has run out, that language stops instead of restarting.",
      "The captions window keeps one height instead of growing and shrinking with the text. It is as many rows tall as Caption lines on screen in Settings (six unless you changed it); a change there takes effect at the next Go Live.",
    ],
  },
  {
    version: "1.4",
    date: "2026-11-09",
    title: "Plans and billing",
    lines: [
      "Setup now shows your organization's plan under its name, with Choose a plan and Manage billing. Paying happens on Stripe's own page.",
      "Opening the phone room needs a plan, an Event Pass, or the trial (14 days from signup, with 30 minutes of included translation; phones connect directly during the trial, without the relay). Billing never closes a room in the middle of an event, and translation to your desk outputs never needs a plan.",
      "An Event Pass can cover more than two languages: choose how many on the card, and the price follows.",
      "New accounts need a password of at least 12 characters, matching what the server already required.",
    ],
  },
  {
    version: "1.3",
    date: "2026-11-08",
    title: "Translate without a key on included time",
    lines: [
      "An organization without its own Google key can now go live on included translation time: a 30-minute trial for every new organization (minutes count per language, so 15 each in two), and more with an Event Pass or a Managed plan. Setup shows how much is left, and the event log warns when less than 20 minutes remain.",
      "If your organization has its own key selected, nothing changes — the console always uses your key first.",
    ],
  },
  {
    version: "1.2",
    date: "2026-11-08",
    title: "Phones off the wifi can listen, a full room says so, and a failed feed retries",
    lines: [
      "When this console is signed in to an organization with the phone relay switched on, phones that cannot reach the laptop directly — guest wifi that keeps devices apart, or cellular — now get their audio through that relay. Phones on the same network as the laptop still connect directly, as before.",
      "A room holds 40 phones. The 41st now reads that the room is full, in its own language, instead of waiting and then saying nothing has started.",
      "A feed that fails after a long outage still shows FAILED, but now tries again every 30 seconds on its own, and phones already listening to it hear it again when it comes back. End stops the retries.",
      "Wording across the console now says organization and event instead of church and service. There is a second glossary template for events; the church one is still offered beside it.",
    ],
  },
  {
    version: "1.1",
    date: "2026-11-01",
    title: "Translation comes out 10 dB lower, and the volume fader reads in dB",
    lines: [
      "The translated voice now leaves the console 10 decibels lower on every speaker and desk output. If you pulled the translation channels down at the desk to make up for it running hot, bring them back up before the service, or they will be 10 decibels too quiet. If you turned the console's own volume down instead, raise it by the same amount.",
      "Reload every console that is open, on every machine, so they all play at the new level. One left open from before still plays 10 decibels hotter.",
      "The volume fader now works in decibels, from muted up to full, and shows its level beside it. Every part of its travel does something you can hear. Your saved level was converted, so it plays at the same loudness as before, apart from the 10 decibels above. A level saved within a hair of mute comes back at the fader's lowest audible step instead.",
      "Phones are not turned down by the 10 decibels. They still follow the volume fader.",
      "The volume you saved is now used when you go live, including on a machine that just signed in to the organization's account. Before, a fresh sign-in could go live at full volume while Settings showed the saved level.",
      "The test beep now plays at the same level the translation will, so you can set the desk from it.",
    ],
  },
  {
    version: "1.0",
    date: "2026-08-30",
    title: "Phones stay connected, and pick their own language",
    lines: [
      "A phone that drops now reconnects itself instead of showing the join screen again. Nobody has to keep tapping Start listening through a service.",
      "A visitor can pick a language you did not configure, and the console starts a translation for it on the spot. Settings sets how many of these may run at once; each one is billed to your organization's API key and appears on the Live screen while it runs.",
      "Korean was added, along with the rest of the languages the listener page can speak.",
      "The console now warns you when its input carries two voices — a speaker and a stage interpreter both reaching the desk send. It appears under the gate fader while the service is running.",
      "Settings has a switch for when a human interpreter is in the room, which asks the translator not to repeat what the interpreter already said.",
      "The QR screen prints. With the venue wifi filled in under Settings, the sheet carries a second code that joins the network, so a visitor scans one and then the other.",
    ],
  },
];

/// The newest entry's date, or null when there are no notes at all. This is the
/// value `notesSeenDate` is compared against, so it is the one definition of
/// "up to date" the console has.
export function latestNoteDate(notes: readonly ReleaseNote[] = RELEASE_NOTES): string | null {
  return notes[0]?.date ?? null;
}

/// What this console calls itself, for the nameplate. Read off the newest note
/// so the number and the description of what it contains cannot disagree.
export function appVersion(notes: readonly ReleaseNote[] = RELEASE_NOTES): string | null {
  return notes[0]?.version ?? null;
}

/// Whether the nameplate should carry its unread dot.
///
/// A console that has NEVER recorded a look shows the dot: a desk running a
/// version it has not been introduced to is exactly the case this exists for.
/// The alternative — treating "no record" as "nothing new" — would hide the
/// notes from every operator who had not already found them, which is all of
/// them.
export function hasUnreadNotes(
  seenDate: string | null,
  notes: readonly ReleaseNote[] = RELEASE_NOTES,
): boolean {
  const latest = latestNoteDate(notes);
  if (latest === null) return false;
  return seenDate === null || seenDate < latest;
}
