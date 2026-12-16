/// Phone side of listener streaming, and the definitive test of the one
/// question the background-audio spike could not answer: does WebRTC audio keep
/// playing when an iPhone locks?
///
/// The spike's same-page loopback was confounded because iOS Safari has no
/// HTMLMediaElement.captureStream, so its sender fell back to a Web Audio
/// source that suspended alongside the receiver. Here the sender is a different
/// machine, so a stall can only mean the receiver stopped.
///
/// Playback is a media element and NOTHING ELSE. The 2026-08-02 iPhone run
/// showed an AudioContext is interrupted within seconds of locking, so volume,
/// mixing, and metering on this page must all use the element — routing
/// listener audio through a Web Audio graph would guarantee the failure this
/// page exists to rule out.
import "./listener.css";
import { rtcProgress } from "./lib/rtcProgress";
import { silenceUrl } from "./lib/toneWav";
import {
  connectionAction,
  iceGathered,
  normalizeRoomCode,
  generatePeerId,
  rateLimitWaitMs,
  SignalClient,
  SignalError,
  type RoomFeed,
} from "./lib/signaling";
import { GEMINI_TARGETS, planReconnect } from "./lib/geminiLive";
import type { Language } from "./lib/languages";
import { CAPTION_CHANNEL, ROOM_FULL_ANSWER } from "./channel/listenerBroadcast";
import { isNearBottom, parseCaptionMessage, TranscriptStore } from "./lib/captionSync";
import {
  baseLanguage,
  languageDirection,
  canonicalLanguage,
  nativeLanguageName,
  stringsFor,
  type ListenerStrings,
} from "./lib/listenerStrings";
import { soundIcon } from "./lib/soundIcon";
import {
  pickSelectedLanguage,
  planSwitchFallback,
  resolveLangNote,
  roomLangNote,
  type LangNote,
  type SwitchFailReason,
  type SwitchFallback,
} from "./lib/languagePicker";
import { loadSavedRooms, removeSavedRoom, saveRoom } from "./lib/savedRooms";
import {
  dismissInstallPrompt,
  isInstallPromptDismissed,
  isStandaloneMode,
  resolveInstallPrompt,
  type InstallPromptKind,
} from "./lib/installPrompt";

/// FALLBACK ONLY. The picker is normally filled from the room itself — the
/// console publishes the languages it will serve and the phone offers exactly
/// those, because a list of everything the build knows promises languages
/// nobody in the building is speaking.
///
/// This is what remains when the room cannot be read — an older console that
/// publishes nothing, or a signalling store that is down. Offering everything is
/// the strictly-worse behaviour this page used to have, which beats offering
/// nothing. Note what it cannot do: mark which of these would have to be
/// STARTED. Without the room's answer the page does not know, so a language
/// picked off this list gets the plain "connecting" wait rather than the
/// "starting your language" one — honest, because the page genuinely does not
/// know which it is.
///
/// Gemini's targets alone, since 2026-08-20. It used to be a de-duplicated union
/// with the OpenAI engine's 13 outputs; with one engine left, the union would
/// have offered languages no console can broadcast.
const LISTEN_LANGUAGES: Language[] = GEMINI_TARGETS.map((l) => ({ code: l.code, name: l.name }));

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
/// How often a phone asks whether the console has answered it yet. On a LAN the
/// answer is there by the first poll — the console pulls offers once a second
/// and answers in the same tick — so a faster poll buys nothing and costs the
/// shared rate bucket: this was 700 ms until 2026-09-03, and thirty phones
/// rebuilding at once after an access-point reboot could spend the whole
/// congregation's minute on answer polls alone. The total wait is unchanged.
const ANSWER_POLL_MS = 1500;
const ANSWER_TIMEOUT_MS = 25000;
/// What a throttled phone waits when the server did not say (an older deploy,
/// or a proxy that dropped Retry-After). The rate window is a minute, so ten
/// seconds re-asks a few times per window without adding to the storm.
const RATE_LIMIT_WAIT_MS = 10_000;
/// The most one join will spend waiting out throttles before that counts as
/// the attempt failing. Two full rate windows: a room still refusing after that
/// is not busy, it is broken, and the reconnect ladder is the right tool.
const RATE_LIMIT_PATIENCE_MS = 120_000;
/// How often a phone that already knows its room re-asks whether the service
/// has started. The point of a printed QR is that it can be scanned before
/// anyone goes live, so the page has to notice on its own when the room opens
/// — a congregant who scanned at five to the hour should not have to know to
/// pull-to-refresh.
const ROOM_WATCH_MS = 5000;
/// How long to wait for the console to bind the caption channel before saying
/// it never will. Comfortably past a LAN handshake, short enough that a reader
/// isn't left staring at "connecting".
const CAPTION_WAIT_MS = 8000;

const codeEntry = document.getElementById("codeEntry") as HTMLInputElement;
const savedRoomsEl = document.getElementById("savedRooms") as HTMLElement;
const savedRoomsLabel = document.getElementById("savedRoomsLabel") as HTMLElement;
const savedRoomsList = document.getElementById("savedRoomsList") as HTMLElement;
const langSelect = document.getElementById("langSelect") as HTMLSelectElement;
const cantHearBtn = document.getElementById("cantHear") as HTMLButtonElement;
const langNote = document.getElementById("langNote") as HTMLElement;
const captionSize = document.getElementById("captionSize") as HTMLButtonElement;
const languagePicker = document.getElementById("languagePicker") as HTMLButtonElement;
const languageDialog = document.getElementById("languageDialog") as HTMLDialogElement;
const switchList = document.getElementById("switchList") as HTMLElement;
const switchGo = document.getElementById("switchGo") as HTMLButtonElement;
const switchCancel = document.getElementById("switchCancel") as HTMLButtonElement;
const switchNote = document.getElementById("switchNote") as HTMLElement;
const switchAlert = document.getElementById("switchAlert") as HTMLElement;
const captionsEl = document.getElementById("captions") as HTMLElement;
const jumpLatestBtn = document.getElementById("jumpLatest") as HTMLButtonElement;
const jumpLatestLabel = document.getElementById("jumpLatestLabel") as HTMLElement;
const soundToggle = document.getElementById("soundToggle") as HTMLButtonElement;
const soundIconEl = document.getElementById("soundIcon") as HTMLElement;
const soundLabel = document.getElementById("soundToggleLabel") as HTMLElement;
const liveNote = document.getElementById("liveNote") as HTMLElement;
const codeLabel = document.getElementById("codeLabel") as HTMLElement;
const langLabel = document.getElementById("langLabel") as HTMLElement;
const statusLabel = document.getElementById("statusLabel") as HTMLElement;
const joinNote = document.getElementById("joinNote") as HTMLElement;
const youListenEl = document.getElementById("youListen") as HTMLElement;
const joinBtn = document.getElementById("join") as HTMLButtonElement;
const statusEl = document.getElementById("status") as HTMLElement;
const joinPanel = document.getElementById("joinPanel") as HTMLElement;
const livePanel = document.getElementById("livePanel") as HTMLElement;
const liveTally = document.getElementById("liveTally") as HTMLElement;
const liveLang = document.getElementById("liveLang") as HTMLElement;
const liveRoom = document.getElementById("liveRoom") as HTMLElement;
const greetingEl = document.getElementById("greeting") as HTMLElement;
const greetingAltEl = document.getElementById("greetingAlt") as HTMLElement;
const leaveBtn = document.getElementById("leave") as HTMLButtonElement;
const installPromptEl = document.getElementById("installPrompt") as HTMLElement;
const installTitleEl = document.getElementById("installTitle") as HTMLElement;
const installBodyEl = document.getElementById("installBody") as HTMLElement;
const installActionBtn = document.getElementById("installAction") as HTMLButtonElement;
const installDismissBtn = document.getElementById("installDismiss") as HTMLButtonElement;

/// The console, not the page. This log used to render into a pane a congregant
/// could open, because the page was also the rig that answered "does WebRTC
/// audio survive a locked iPhone?" — measured, answered yes, and the rig
/// removed on 2026-08-30. The lines themselves stay: a phone that drops
/// mid-service is diagnosed by attaching Safari to it and reading these.
const startedAt = performance.now();
function log(message: string): void {
  const at = ((performance.now() - startedAt) / 1000).toFixed(2).padStart(7, " ");
  console.log(`${at}s  ${message}`);
}

/// MARK: The page's language
///
/// Everything a congregant reads follows the language they picked to LISTEN in
/// — a page that asks for Estonian and then keeps explaining itself in English
/// is only half-translated, and the person who most needs this product is the
/// one who can't read the interface around it. So the UI language is the
/// picker's current value (the phone's own language until they touch it), and
/// every string is re-applied whenever that changes.
///
/// Nothing here is stored as rendered text: each surface keeps the *reason* it
/// says what it says (a status key, a note kind, a caption kind) so switching
/// language re-renders the current state rather than freezing the old words.
let strings: ListenerStrings = stringsFor(navigator.language);

type StatusKey =
  | "notJoined"
  | "connecting"
  | "failed"
  | "left"
  | "badCode"
  | "notStarted"
  | "starting"
  | "noLanguage"
  | "roomFull";
let statusKey: StatusKey = "notJoined";

/// What the room said about itself, independent of which language is currently
/// picked. Kept apart from what is DISPLAYED because a language nobody is
/// speaking yet has a note of its own that overrides it — see renderLangNote.
let langNoteState: LangNote = { kind: "enterCode" };

type TallyKey = "connected" | "noAudio" | "reconnecting" | "lost";
let tallyKey: TallyKey = "connected";

type CaptionKey = "connecting" | "waiting" | "none";
/// null once real words have replaced the placeholder — re-localizing must not
/// wipe the sermon out from under a reader.
let captionKey: CaptionKey | null = null;

function setStatus(key: StatusKey): void {
  statusKey = key;
  statusEl.textContent = {
    notJoined: strings.statusNotJoined,
    connecting: strings.statusConnecting,
    failed: strings.statusFailed,
    left: strings.statusLeft,
    badCode: strings.statusBadCode,
    notStarted: strings.statusNotStarted,
    starting: strings.statusStarting,
    noLanguage: strings.statusNoLanguage,
    roomFull: strings.statusRoomFull,
  }[key];
}

/// WebRTC's own vocabulary, reduced to the three things a congregant can act
/// on. "new"/"connected" are still on the way to the live panel, so they read
/// as connecting rather than as states of their own.
function setStatusFromConnection(state: RTCPeerConnectionState): void {
  setStatus(state === "failed" || state === "closed" ? "failed" : "connecting");
}

function setLangNote(note: LangNote): void {
  langNoteState = note;
  renderLangNote();
}

/// The line under the picker, which answers whichever question is live.
///
/// A language the room will have to START answers a different question than the
/// room does: not "what is this service in" but "what happens when I tap the
/// button". So the on-demand note wins whenever the current choice carries the
/// flag — the congregant is about to wait several seconds, and telling them
/// afterwards is not telling them.
///
/// Re-rendered on every picker change as well as every room refresh, because
/// the answer depends on the selection and the selection moves under it.
function renderLangNote(): void {
  langNote.textContent = resolveLangNote(langNoteState, selectedIsOnDemand(), strings);
}

/// Whether the picked language is one the console would have to start.
///
/// Read off the option rather than held in a variable: the picker is refilled
/// while the congregant is looking at it (every time the room is re-read), and
/// a parallel copy of "which one is on demand" would be the thing that goes
/// stale between the refill and the tap.
function selectedIsOnDemand(): boolean {
  return langSelect.selectedOptions[0]?.dataset["onDemand"] === "1";
}

/// Re-typesets the whole page in `code`'s language. Cheap and idempotent, so it
/// can run on every picker change.
function applyLanguage(code: string): void {
  strings = stringsFor(code);
  // The document's language follows its words. listen.html ships `lang="en"`,
  // and a screen reader voices whatever the document claims — so a Russian
  // page left tagged English was read aloud in an English voice, which is the
  // one reader this surface most needs to get right.
  document.documentElement.lang = baseLanguage(code) || "en";
  document.documentElement.dir = languageDirection(code);

  greetingEl.textContent = strings.greeting;
  const others = ["Welcome", "Tere tulemast", "Добро пожаловать"].filter(
    (g) => g !== strings.greeting,
  );
  greetingAltEl.textContent = others.join(" · ");

  codeLabel.textContent = strings.roomCodeLabel;
  savedRoomsLabel.textContent = strings.recentRoomsLabel;
  langLabel.textContent = strings.languageLabel;
  joinBtn.textContent = strings.joinButton;
  joinNote.textContent = strings.joinNote;
  statusLabel.textContent = strings.statusLabel;
  codeEntry.setAttribute("aria-label", strings.roomCodeLabel);

  youListenEl.textContent = strings.youListen;
  captionSize.setAttribute("aria-label", strings.largeCaptions);
  document.getElementById("switchLabel")!.textContent = strings.languageLabel;
  switchGo.textContent = strings.joinButton;
  switchCancel.textContent = strings.cancel;
  leaveBtn.textContent = strings.leave;
  jumpLatestLabel.textContent = strings.jumpToLatest;
  installTitleEl.textContent = strings.installTitle;
  installActionBtn.textContent = strings.installButton;
  installDismissBtn.textContent = strings.installDismiss;

  setStatus(statusKey);
  setLangNote(langNoteState);
  setTally(tallyKey);
  setSound(soundOn);
  if (captionKey) setCaptionPlaceholder(captionKey);
  renderSavedRooms();
  renderCantHear();
  renderInstallPrompt();
  if (!livePanel.hidden) syncMediaSession();
}

const signal = new SignalClient();

/// Starts on looping silence rather than empty. iOS only honours play() inside
/// a live user gesture, and the incoming track does not exist until ICE
/// gathering, the offer POST, and the answer poll have all finished — many
/// seconds after the tap that began the join. Playing silence during the tap
/// unlocks the element; once unlocked it keeps the privilege, so swapping in
/// the live stream later plays without a fresh gesture.
///
/// One object URL for the life of the page. The blob behind it never changes,
/// and an object URL is only released by revoking it or unloading the document
/// — so minting a fresh one on every Leave, as this did until 2026-09-03, held
/// a new copy of the WAV per re-join for as long as the tab stayed open.
const SILENCE_URL = silenceUrl(2);
const player = document.createElement("audio");
player.src = SILENCE_URL;
player.loop = true;
player.autoplay = true;
document.body.appendChild(player);
for (const evt of ["play", "playing", "pause", "waiting", "stalled", "suspend", "error"]) {
  player.addEventListener(evt, () => log(`player: ${evt}`));
}

/// MUST be called synchronously from the tap handler — anything awaited first
/// spends the user activation.
///
/// Unmuted for the length of the call even though the page joins silent: the
/// privilege iOS grants is the one it was asked for, and asking while muted
/// would be asking for less than the element later needs. The source is two
/// seconds of digital silence, so nothing can be heard either way — and `muted`
/// is put straight back before the tap returns.
function unlockPlayback(): void {
  // A language switch can still be playing real speech. A silent reader
  // must never be unmuted while the new choice is being checked.
  if (!player.srcObject) player.muted = false;
  player.play().then(
    () => log("player: unlocked by tap"),
    (e: unknown) => log(`player: unlock REJECTED — ${String(e)}`),
  );
  player.muted = !soundOn;
}
/// Whether a tap has ever unlocked the element. The privilege iOS grants lasts
/// for the life of the element, so once this is true the page may start a join
/// on its own — which is what lets a phone that scanned the sign before the
/// service, and tapped, begin listening the moment the desk goes live.
let playbackUnlocked = false;

let receiver: RTCPeerConnection | null = null;
let stallTimer: number | null = null;
let lastProgressS: number | null = null;

/// The listening tally: same rule as the console — the word is always there,
/// colour never carries the meaning alone. The word is also in the listener's
/// own language, which is the whole point of the surface.
///
/// Every state's word is in the pill, stacked in one cell, and only the current
/// one is visible: the pill is always as wide as this language's widest state.
/// The language block beside it then lands in the same place whatever the
/// stall watch says, instead of jumping under the pill on "Reconnecting" and
/// moving the captions mid-read.
function setTally(key: TallyKey): void {
  tallyKey = key;
  const cls = key === "connected" ? "" : key === "lost" ? " danger" : " warn";
  liveTally.className = `tally${cls}`;
  const words: Record<TallyKey, string> = {
    connected: strings.tallyConnected,
    noAudio: strings.tallyNoAudio,
    reconnecting: strings.tallyReconnecting,
    lost: strings.tallyLost,
  };
  liveTally.replaceChildren(
    ...(Object.keys(words) as TallyKey[]).map((k) => {
      const word = document.createElement("span");
      word.textContent = words[k];
      if (k === key) word.className = "on";
      else word.setAttribute("aria-hidden", "true");
      return word;
    }),
  );
}

/// Silence on the listener page must be as loud as on the console: poll the
/// receiver's own sample counter (PLC subtracted, so a stalled stream cannot
/// read as healthy) and say so when nothing is arriving.
function startStallWatch(): void {
  stopStallWatch();
  stallTimer = window.setInterval(() => {
    void (async () => {
      if (!receiver) return;
      const { seconds, degraded } = await rtcProgress(receiver, player);
      // No counter on this browser — the tally stays on the connection state
      // rather than inventing a health it can't measure.
      if (degraded) return;
      if (lastProgressS !== null) {
        setTally(seconds - lastProgressS < 1.5 ? "noAudio" : "connected");
      }
      lastProgressS = seconds;
    })();
  }, 3000);
}

function stopStallWatch(): void {
  if (stallTimer !== null) {
    clearInterval(stallTimer);
    stallTimer = null;
  }
  lastProgressS = null;
}

function clearSwitchAlert(): void {
  switchAlert.textContent = "";
  switchAlert.hidden = true;
}

function switchFailureText(reason: SwitchFailReason): string {
  switch (reason) {
    case "noLanguage":
      return strings.statusNoLanguage;
    case "roomFull":
      return strings.statusRoomFull;
    case "failed":
      return strings.statusFailed;
  }
}

function showListening(): void {
  switchFallback = null;
  if (switchFailedReason) {
    switchAlert.textContent = switchFailureText(switchFailedReason);
    switchAlert.hidden = false;
    switchFailedReason = null;
  } else {
    clearSwitchAlert();
  }
  const firstShow = livePanel.hidden;
  joinPanel.hidden = true;
  livePanel.hidden = false;
  document.body.classList.add("listening");
  languagePicker.disabled = langSelect.options.length < 2 || typeof languageDialog.showModal !== "function";
  const room = normalizeRoomCode(codeEntry.value);
  // Language and room are separate registers: the language is what the
  // congregant chose (large, spoken-word serif); the room is telemetry.
  //
  // Written the way its own speakers write it — "Eesti keel", not "Estonian".
  // Someone who reads no English still recognizes their language here.
  liveLang.textContent = selectedLanguageName();
  liveRoom.textContent = room ? `${strings.roomCodeLabel} \u2066${room}\u2069` : "";
  if (room) {
    saveRoom(room, langSelect.value);
    renderSavedRooms();
  }
  // Only on the way onto the panel. This also runs when a connection that
  // wobbled through `disconnected` settles back to `connected` on the same
  // peer, and resetting the pane then wiped the sermon out from under a
  // reader — the console does not resend text that has not changed, so the
  // words did not come back until somebody next spoke.
  if (firstShow) setCaptionPlaceholder("connecting");
  startStallWatch();
  syncMediaSession();
  void syncWakeLock();
}

function showJoin(): void {
  stopStallWatch();
  clearMediaSession();
  clearSwitchAlert();
  if (languageDialog.open) languageDialog.close();
  document.body.classList.remove("listening");
  livePanel.hidden = true;
  joinPanel.hidden = false;
  joinBtn.disabled = false;
  transcript.clear();
  captionNodes.clear();
  captionsEl.replaceChildren();
  captionKey = null;
  autoScroll = true;
  updateJumpLatest();
  renderSavedRooms();
  renderInstallPrompt();
  // A fresh join starts silent, exactly like the first one: the reason sound
  // is off by default is that a phone must never announce itself in a quiet
  // room, and that is no less true the second time.
  setSound(false);
  void syncWakeLock();
}

/// The chosen language, named as its own speakers write it. Falls back to the
/// console's English name for anything this build has no native name for.
function selectedLanguageName(): string {
  const option = langSelect.selectedOptions[0];
  const fallback = option?.dataset["englishName"] ?? option?.textContent ?? langSelect.value;
  return nativeLanguageName(langSelect.value, fallback);
}
/// Language remembered for a saved room the congregant just tapped, held until
/// that room's feed list arrives so it survives switching away from a room with
/// a narrower menu.
let pendingSavedLang: string | null = null;

function findLanguageOption(code: string): string | null {
  const target = canonicalLanguage(code);
  for (const option of langSelect.options) {
    if (option.value === code || canonicalLanguage(option.value) === target) {
      return option.value;
    }
  }
  return null;
}

/// MARK: Recent rooms (lib/savedRooms)
///
/// Previously joined codes sit under the code input so regulars rejoin in one
/// tap without retyping every Sunday. Hidden when there is nothing stored.
function renderSavedRooms(): void {
  const rooms = loadSavedRooms();
  savedRoomsEl.hidden = rooms.length === 0;
  if (rooms.length === 0) {
    savedRoomsList.replaceChildren();
    return;
  }
  const current = normalizeRoomCode(codeEntry.value);
  const chips = rooms.map((entry) => {
    const chip = document.createElement("div");
    chip.className = entry.code === current ? "saved-room active" : "saved-room";

    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "saved-room-pick";
    pick.textContent = entry.code;
    if (entry.code === current) pick.setAttribute("aria-current", "true");
    pick.addEventListener("click", () => {
      codeEntry.value = entry.code;
      if (entry.lang) {
        pendingSavedLang = entry.lang;
        const direct = findLanguageOption(entry.lang);
        if (direct) {
          langSelect.value = direct;
          applyLanguage(direct);
        }
      } else {
        pendingSavedLang = null;
      }
      void refreshLanguages(entry.code);
      renderSavedRooms();
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "saved-room-remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", strings.removeSavedRoom(entry.code));
    remove.addEventListener("click", () => {
      removeSavedRoom(entry.code);
      renderSavedRooms();
    });

    chip.append(pick, remove);
    return chip;
  });
  savedRoomsList.replaceChildren(...chips);
}

/// The room whose languages are currently in the picker, so re-typing the same
/// code doesn't re-fetch, and a reply that arrives after the code changed is
/// discarded rather than overwriting a newer list.
let offeredRoom: string | null = null;

/// Languages are named, never coded — "Estonian", never "et-EE". A congregant
/// should not have to know a language tag to hear a sermon.
///
/// An existing choice is kept when the new list still carries it: the picker is
/// refilled while someone is looking at it, and having their selection jump as
/// they typed the last character of the code would be its own bug.
function fillLanguages(list: RoomFeed[], note: LangNote): void {
  const chosen = langSelect.value;
  const savedTarget = pendingSavedLang;
  pendingSavedLang = null;
  langSelect.replaceChildren(...list.map((l) => el("option", l.code, l.name, l.onDemand === true)));
  // Compared as languages, not as strings: a Norwegian phone says "nb-NO" and
  // the menu says "no", and a prefix match between the two found nothing.
  const savedMatch = savedTarget
    ? list.find((l) => l.code === savedTarget || canonicalLanguage(l.code) === canonicalLanguage(savedTarget))
    : undefined;
  const keep = savedMatch?.code ?? pickSelectedLanguage(list, chosen, navigator.language);
  if (keep) langSelect.value = keep;
  setLangNote(note);
  // The picker's own selection is what the page speaks, so refilling it can
  // change the language the page is written in.
  applyLanguage(langSelect.value);
}

/// Ask the room what it is broadcasting and offer exactly that.
///
/// Failure is never fatal here: an older console publishes nothing and a
/// signalling store can be down, and in both cases offering every language the
/// build knows is how this page has always behaved. Losing the picker entirely
/// because a lookup failed would be a worse trade than an over-long list.
///
/// `fromWatch` marks a call made by the room watch rather than by the
/// congregant typing: it is the one caller that may START a join, below.
async function refreshLanguages(room: string, { fromWatch = false } = {}): Promise<void> {
  if (room === offeredRoom) return;
  let feeds: RoomFeed[] | null = null;
  let unreadable = false;
  try {
    feeds = await signal.roomFeeds(room);
  } catch (e) {
    unreadable = true;
    log(`languages: could not read room ${room} — ${String(e)}`);
  }
  // Discarded if the code changed while this was in flight.
  if (normalizeRoomCode(codeEntry.value) !== room) return;
  if (!feeds) {
    offeredRoom = null;
    // Two different silences, and a congregant can act on exactly one of them.
    // A room nobody has published to is a service that has not started —
    // ordinary five minutes before the hour, and the printed QR's normal
    // state. A lookup that FAILED is our problem, not theirs.
    fillLanguages(LISTEN_LANGUAGES, unreadable ? { kind: "unreadable" } : { kind: "notOpen" });
    if (!unreadable) watchForRoom(room);
    return;
  }
  offeredRoom = room;
  stopRoomWatch();
  const live = feeds.filter((f) => !f.onDemand);
  fillLanguages(feeds, roomLangNote(feeds));
  const onDemand = feeds.length - live.length;
  log(
    `languages: room ${room} offers ${live.map((f) => f.code).join(", ") || "none live"}` +
      (onDemand > 0 ? ` (+${onDemand} on request)` : ""),
  );

  // The room just opened under a phone that already tried it. "This service
  // hasn't started yet" was true when it was said and is now false, and the
  // operator notes promise that a phone which scanned the sign early starts
  // listening by itself when the desk goes live — no re-scan, no refresh.
  // Until 2026-09-03 this re-rendered the same stale status and did nothing.
  //
  // The join needs no gesture: the tap that produced "hasn't started" already
  // unlocked the element, and the privilege outlives the attempt.
  //
  // It cannot loop TIGHTLY: join() puts the status on "connecting"
  // synchronously and stops the watch, so nothing fires during the attempt.
  // It CAN come back here — deliberately. When the attempt ends with nobody
  // answering again (a console that opened its room a few seconds before its
  // first feed was ready, and refused or was too slow), join() re-arms the
  // watch and forgets `offeredRoom`, so the next tick re-reads the room and
  // passes through here once more: one attempt per ~30 s (a 25 s wait plus
  // the watch's own 5 s cadence) for as long as the room says it is open and
  // nobody answers. Until 2026-09-03 the second pass found the room already
  // offered and returned at the top, and a phone whose one automatic join was
  // a few seconds early sat on "hasn't started yet" with the service on air.
  //
  // Only `notStarted` re-joins. A language the console REFUSED to start
  // (`noLanguage`) will not be started by asking again; that state waits for
  // the congregant to pick one of the others, and the re-read that lands here
  // has already refilled the picker with what the room offers now. Only the
  // WATCH may start a join: a congregant who retyped a different code is asking
  // about a room, not joining it, and for them the stale line simply goes away.
  if (statusKey === "notStarted") {
    if (fromWatch && playbackUnlocked && livePanel.hidden) {
      log("room opened — joining by itself");
      void join().catch(joinFailed);
    } else {
      setStatus("notJoined");
    }
  }
}

/// A room that isn't open yet is re-checked on a slow timer until it is. This
/// is what makes a printed, permanent QR usable: someone scans it before the
/// service, sets the phone down, and the page fills in its languages by itself
/// the moment the sound desk goes live.
let roomWatchTimer: number | null = null;
function watchForRoom(room: string): void {
  stopRoomWatch();
  roomWatchTimer = window.setInterval(() => {
    if (normalizeRoomCode(codeEntry.value) !== room || !livePanel.hidden) {
      stopRoomWatch();
      return;
    }
    // A phone face-down in a pocket is not waiting to be told the service
    // started; polling it would be an unauthenticated request a minute, all
    // week, from every phone that ever scanned the sign.
    if (document.visibilityState !== "visible") return;
    void refreshLanguages(room, { fromWatch: true });
  }, ROOM_WATCH_MS);
}

function stopRoomWatch(): void {
  if (roomWatchTimer !== null) {
    clearInterval(roomWatchTimer);
    roomWatchTimer = null;
  }
}

/// Full-session transcript state and its DOM nodes by line id, so an open
/// phrase grows in place and earlier lines stay scrollable for the whole sermon.
const transcript = new TranscriptStore();
const captionNodes = new Map<number, HTMLElement>();
/// True while the reader is following live at the bottom; paused when they
/// scroll up to re-read earlier lines, resumed when they scroll back or tap
/// "Jump to latest".
let autoScroll = true;
let autoScrollGuardUntil = 0;

function scrollCaptionsToBottom(): void {
  autoScrollGuardUntil = performance.now() + 80;
  captionsEl.scrollTop = captionsEl.scrollHeight;
}

const SIZE_KEY = "every-tongue.large-captions";
function setCaptionSize(large: boolean): void {
  // While reading back, anchor the first visible sentence through reflow.
  const top = captionsEl.getBoundingClientRect().top;
  const anchor = autoScroll
    ? null
    : Array.from(captionsEl.children).find((line) => line.getBoundingClientRect().bottom > top);
  const before = anchor?.getBoundingClientRect().top ?? top;
  captionSize.setAttribute("aria-pressed", String(large));
  captionsEl.classList.toggle("large", large);
  if (autoScroll) scrollCaptionsToBottom();
  else if (anchor) captionsEl.scrollTop += anchor.getBoundingClientRect().top - before;
}

try {
  setCaptionSize(localStorage.getItem(SIZE_KEY) === "true");
} catch { /* Private browsing can block storage. */ }

captionSize.addEventListener("click", () => {
  const large = !captionsEl.classList.contains("large");
  setCaptionSize(large);
  try {
    localStorage.setItem(SIZE_KEY, String(large));
  } catch { /* This session still gets the new size. */ }
});

// Sound controls, the keyboard and orientation changes can all resize the well.
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => {
    if (autoScroll) scrollCaptionsToBottom();
  }).observe(captionsEl);
}

function updateJumpLatest(): void {
  captionsEl.classList.toggle("following", autoScroll && captionKey === null);
  jumpLatestBtn.hidden = autoScroll || captionKey !== null || transcript.size === 0;
}

captionsEl.addEventListener("scroll", () => {
  const near = isNearBottom(captionsEl);
  if (!near && performance.now() < autoScrollGuardUntil) return;
  autoScroll = near;
  updateJumpLatest();
});

jumpLatestBtn.addEventListener("click", () => {
  autoScroll = true;
  scrollCaptionsToBottom();
  updateJumpLatest();
});

function setCaptionPlaceholder(key: CaptionKey): void {
  captionKey = key;
  transcript.clear();
  autoScroll = true;
  const text = {
    connecting: strings.capConnecting,
    waiting: strings.capWaiting,
    none: strings.capNone,
  }[key];
  const existing = captionNodes.get(-1);
  if (existing) {
    if (existing.textContent !== text) existing.textContent = text;
    updateJumpLatest();
    return;
  }
  captionNodes.clear();
  const placeholder = el2("div", "placeholder", text);
  captionNodes.set(-1, placeholder);
  captionsEl.replaceChildren(placeholder);
  updateJumpLatest();
}

/// Inserts a new caption node into `captionsEl` in ascending line-id order.
/// In the normal live case the new line has the highest id and appends in O(1).
function insertCaptionNode(id: number, node: HTMLElement): void {
  node.dataset["id"] = String(id);
  const last = captionsEl.lastElementChild as HTMLElement | null;
  const lastId = last?.dataset["id"] !== undefined ? Number(last.dataset["id"]) : -Infinity;
  if (id > lastId) {
    captionsEl.append(node);
    return;
  }
  for (const child of captionsEl.children) {
    const childId = Number((child as HTMLElement).dataset["id"]);
    if (childId > id) {
      captionsEl.insertBefore(node, child);
      return;
    }
  }
  captionsEl.append(node);
}

/// Renders what the console sent (snapshot or incremental patch). Same line
/// grammar as the console's own pane: finished sentences settle, the phrase
/// still arriving stays open, and earlier sentences stay above to scroll back.
///
/// Every failure is contained — a malformed payload leaves the last good text
/// on screen. A reader with no earbuds has nothing else, so the pane must not
/// be able to blank itself.
let liveRegionTimer: number | null = null;

function applyCaptions(data: unknown): void {
  const msg = parseCaptionMessage(data);
  if (!msg) return;

  // Capture intent before DOM mutations shift scrollHeight.
  const shouldFollow = autoScroll;
  const result = transcript.apply(msg);

  if (result.reset) {
    captionNodes.clear();
    captionsEl.replaceChildren();
  }

  if (transcript.size === 0) {
    setCaptionPlaceholder("waiting");
    return;
  }

  if (captionNodes.has(-1)) {
    captionNodes.clear();
    captionsEl.replaceChildren();
  }
  // Real words are on screen now, so a later language change must re-typeset
  // the chrome and leave the sermon alone.
  captionKey = null;

  // Suppress live-region announcements during bulk history hydration (e.g.
  // late join or multi-line catch-up) so VoiceOver does not queue the entire
  // sermon backlog to read aloud. Threshold > 2 so a normal sentence break
  // (finalizing one line + opening the next in the same tick) still announces.
  const bulkHydration = result.changed.length > 2;
  if (bulkHydration) {
    captionsEl.setAttribute("aria-live", "off");
    if (liveRegionTimer !== null) clearTimeout(liveRegionTimer);
    liveRegionTimer = window.setTimeout(() => {
      liveRegionTimer = null;
      captionsEl.setAttribute("aria-live", "polite");
    }, 0);
  }

  // Smoothly glide existing lines upward when a new sentence arrives or an open
  // phrase wraps, keeping the incoming line rising cleanly into the focal plane.
  const animateAllowed =
    shouldFollow &&
    !bulkHydration &&
    !captionsEl.classList.contains("large") &&
    !captionsEl.matches(":focus-visible") &&
    window.matchMedia("(prefers-reduced-motion: no-preference) and (prefers-contrast: no-preference)").matches;
  const prevMaxId = Number((captionsEl.lastElementChild as HTMLElement | null)?.dataset["id"] ?? -Infinity);
  const beforeTops = new Map<HTMLElement, number>();
  if (animateAllowed) {
    const viewTop = captionsEl.getBoundingClientRect().top - 40;
    for (let child = captionsEl.lastElementChild as HTMLElement | null; child; child = child.previousElementSibling as HTMLElement | null) {
      if (child.dataset["id"] === undefined) continue;
      const rect = child.getBoundingClientRect();
      if (rect.bottom < viewTop) break;
      beforeTops.set(child, rect.top);
    }
  }

  for (const id of result.removed) {
    const node = captionNodes.get(id);
    if (node) {
      node.remove();
      captionNodes.delete(id);
    }
  }

  for (const line of result.changed) {
    let node = captionNodes.get(line.id);
    if (!node) {
      node = el2("div", line.isFinal ? "final" : "open", line.text);
      node.dir = "auto";
      captionNodes.set(line.id, node);
      insertCaptionNode(line.id, node);
    } else {
      if (node.textContent !== line.text) node.textContent = line.text;
      node.className = line.isFinal ? "final" : "open";
    }
  }

  if (shouldFollow) scrollCaptionsToBottom();
  updateJumpLatest();

  if (animateAllowed && !result.reset && beforeTops.size > 0) {
    const newNodes = result.changed
      .filter((line) => line.id > prevMaxId)
      .map((line) => captionNodes.get(line.id))
      .filter((n): n is HTMLElement => Boolean(n && n.isConnected));
    let maxDy = 0;
    const gliding: { node: HTMLElement; dy: number }[] = [];
    for (const [node, beforeTop] of beforeTops) {
      if (!node.isConnected) continue;
      if (typeof node.getAnimations === "function") {
        for (const anim of node.getAnimations()) {
          if (anim.id === "et-glide") anim.cancel();
        }
      }
      const dy = beforeTop - node.getBoundingClientRect().top;
      if (dy > 0.5 && dy < captionsEl.clientHeight * 0.75) {
        gliding.push({ node, dy });
        if (dy > maxDy) maxDy = dy;
      }
    }
    const duration = newNodes.length > 0 ? 520 : 380;
    for (const { node, dy } of gliding) {
      if (typeof node.animate !== "function") continue;
      const anim = node.animate(
        [{ translate: `0 ${dy}px` }, { translate: "0 0" }],
        { duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
      anim.id = "et-glide";
    }
    if (newNodes.length > 0) {
      const rise = Math.min(Math.max(maxDy || 18, 14), 26);
      for (const node of newNodes) {
        if (typeof node.animate !== "function") continue;
        const glideAnim = node.animate(
          [{ translate: `0 ${rise}px` }, { translate: "0 0" }],
          { duration: 420, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
        glideAnim.id = "et-glide";
        node.animate(
          [{ opacity: 0.2 }, { opacity: 1 }],
          { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        ).id = "et-enter";
      }
    }
  }
}

/// Sound off is MUTE, never pause. The element keeps decoding, so the receiver's
/// sample counter keeps climbing and the stall watch keeps telling the truth —
/// pausing would read as a dead stream within three seconds. It also means
/// turning sound back on is instant and needs no fresh user gesture.
///
/// STARTS OFF, and every re-join starts off again. A congregant joins in the
/// middle of a service, in a room where everyone else is silent, often before
/// their earbuds are in — a page that begins playing out loud embarrasses them
/// in front of the whole church and interrupts the thing they came for. Sound
/// is one deliberate tap away, and the words are already readable without it.
let soundOn = false;
function setSound(on: boolean): void {
  if (on) clearSwitchAlert();
  soundOn = on;
  player.muted = !on;
  soundLabel.textContent = on ? strings.soundTurnOff : strings.soundTurnOn;
  soundToggle.className = on ? "sound-toggle" : "sound-toggle muted";
  soundToggle.setAttribute("aria-pressed", on ? "true" : "false");
  soundIconEl.replaceChildren(soundIcon(on));
  liveNote.textContent = on ? strings.noteSoundOn : strings.noteSoundOff;
  renderCantHear();
  if (!livePanel.hidden) {
    syncMediaSession();
    void syncWakeLock();
  }
}

/// MARK: Lock-screen MediaSession & caption-reader WakeLock
///
/// MediaSession puts the language name and Play/Pause controls on the phone's
/// lock screen once sound is turned on (when muted, iOS keeps lock-screen
/// controls inactive because nothing is routed to the speaker yet) so a
/// congregant with earbuds in can mute or unmute without unlocking. WakeLock
/// keeps the screen awake only while reading captions silently — once sound is
/// on, the listener can lock the phone as usual.
const MEDIA_ARTWORK: MediaImage[] = [
  { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
  { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
];

function syncMediaSession(): void {
  const session = navigator.mediaSession;
  if (!session) return;
  if (typeof MediaMetadata !== "undefined") {
    session.metadata = new MediaMetadata({
      title: selectedLanguageName(),
      artist: "Every Tongue",
      artwork: MEDIA_ARTWORK,
    });
  }
  session.playbackState = soundOn ? "playing" : "paused";
  const handlers: Record<"play" | "pause", () => void> = {
    play: () => {
      setSound(true);
      player.play().then(
        () => {},
        (e: unknown) => log(`mediaSession: play() REJECTED — ${String(e)}`),
      );
    },
    pause: () => {
      setSound(false);
    },
  };
  for (const action of ["play", "pause"] as const) {
    try {
      session.setActionHandler(action, handlers[action]);
    } catch {
      /* action unsupported on this browser */
    }
  }
}

function clearMediaSession(): void {
  const session = navigator.mediaSession;
  if (!session) return;
  session.metadata = null;
  session.playbackState = "none";
  for (const action of ["play", "pause"] as const) {
    try {
      session.setActionHandler(action, null);
    } catch {
      /* action unsupported on this browser */
    }
  }
}

let wakeLock: WakeLockSentinel | null = null;
let wakeLockPending = false;

async function syncWakeLock(): Promise<void> {
  const shouldHold =
    !livePanel.hidden && !soundOn && document.visibilityState === "visible";
  if (!shouldHold) {
    if (wakeLock) {
      const current = wakeLock;
      wakeLock = null;
      await current.release().catch(() => {});
    }
    return;
  }
  if (wakeLock || wakeLockPending || !("wakeLock" in navigator)) return;
  wakeLockPending = true;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    // Re-check after awaiting: the listener may have unmuted, left, or locked
    // the phone while the request was in flight.
    if (livePanel.hidden || soundOn || document.visibilityState !== "visible") {
      await sentinel.release().catch(() => {});
      return;
    }
    wakeLock = sentinel;
    sentinel.addEventListener("release", () => {
      if (wakeLock === sentinel) wakeLock = null;
    });
  } catch (e) {
    log(`wakeLock: unavailable — ${String(e)}`);
  } finally {
    wakeLockPending = false;
  }
}

/// MARK: First-visit mobile Home Screen prompt
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let installPromptDismissed = isInstallPromptDismissed();

function currentInstallPromptKind(): InstallPromptKind {
  return resolveInstallPrompt({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    isStandalone: isStandaloneMode(),
    hasDeferredPrompt: deferredInstallPrompt !== null,
    dismissed: installPromptDismissed,
  });
}

function renderInstallPrompt(): void {
  const kind = currentInstallPromptKind();
  if (kind === "none") {
    installPromptEl.hidden = true;
    return;
  }
  installPromptEl.hidden = false;
  installBodyEl.textContent =
    kind === "android" ? strings.installAndroidNote : strings.installIosSteps;
  installActionBtn.hidden = kind !== "android";
}

function hideInstallPromptPermanently(): void {
  installPromptDismissed = true;
  deferredInstallPrompt = null;
  dismissInstallPrompt();
  renderInstallPrompt();
}

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event as BeforeInstallPromptEvent;
  renderInstallPrompt();
});

window.addEventListener("appinstalled", () => {
  hideInstallPromptPermanently();
});

installActionBtn.addEventListener("click", () => {
  const prompt = deferredInstallPrompt;
  if (!prompt) {
    renderInstallPrompt();
    return;
  }
  deferredInstallPrompt = null;
  void prompt
    .prompt()
    .then(() => prompt.userChoice)
    .then((choice) => {
      if (choice.outcome === "accepted") {
        hideInstallPromptPermanently();
      } else {
        renderInstallPrompt();
      }
    })
    .catch((e: unknown) => {
      log(`installPrompt: prompt failed — ${String(e)}`);
      renderInstallPrompt();
    });
});

installDismissBtn.addEventListener("click", () => {
  hideInstallPromptPermanently();
});

/// The caption channel of the current attempt. Declared ahead of its first reader (renderCantHear runs while the page
/// is still being set up). Held at module scope so the page can carry
/// ONE visibility listener instead of registering another on every join — a
/// dozen reconnects across a bad wifi morning would otherwise leave a dozen
/// listeners behind, all firing at once.
let captionChannel: RTCDataChannel | null = null;

/// MARK: Can't hear?
///
/// A listener with their sound on and nothing in their ears knows translation
/// has stopped before anyone at the desk does. This is the one thing the page
/// sends upstream: a report, over the caption channel that is already open.
///
/// It says "told" only once the console ANSWERS. An older console ignores the
/// message, and a page that claimed the desk knew when nobody did would be the
/// quiet failure this product exists to prevent, moved into the pew.
const CANT_HEAR_COOLDOWN_MS = 60_000;
/// How long the console has to answer. Its answer shares an ordered channel
/// with the caption text, on a phone whose connection is by definition having
/// a bad moment, so this is generous.
const CANT_HEAR_ANSWER_MS = 12_000;
let cantHearState: "idle" | "sending" | "told" = "idle";
let cantHearTimer: number | null = null;
/// The console did not answer a report. It is an older console that cannot
/// hear this, so the link goes away for the rest of the connection: left in
/// place it reset to its first face and looked, to the person pressing it, as
/// if it had worked.
let cantHearUnanswered = false;

function renderCantHear(): void {
  // Sound off is the page's resting state, not a fault to report.
  cantHearBtn.hidden =
    !soundOn || cantHearUnanswered || captionChannel?.readyState !== "open";
  cantHearBtn.textContent = cantHearState === "told" ? strings.cantHearSent : strings.cantHear;
  cantHearBtn.disabled = cantHearState !== "idle";
  cantHearBtn.classList.toggle("told", cantHearState === "told");
}

function resetCantHear(): void {
  if (cantHearTimer !== null) window.clearTimeout(cantHearTimer);
  cantHearTimer = null;
  cantHearState = "idle";
  renderCantHear();
}

cantHearBtn.addEventListener("click", () => {
  if (cantHearState !== "idle" || captionChannel?.readyState !== "open") return;
  try {
    captionChannel.send(JSON.stringify({ cantHear: true }));
  } catch (e) {
    log(`can't hear: could not send — ${String(e)}`);
    return;
  }
  cantHearState = "sending";
  renderCantHear();
  // Unanswered, nothing was promised — and the link is withdrawn.
  cantHearTimer = window.setTimeout(() => {
    cantHearUnanswered = true;
    resetCantHear();
  }, CANT_HEAR_ANSWER_MS);
});

/// The console's acknowledgement, arriving on the caption channel. True when
/// the message was one, so the caller does not hand it to the caption pane.
function noteCantHearAck(data: unknown): boolean {
  if (typeof data !== "string" || !data.includes("toldDesk")) return false;
  try {
    if ((JSON.parse(data) as Record<string, unknown>)["toldDesk"] !== true) return false;
  } catch {
    return false;
  }
  if (cantHearTimer !== null) window.clearTimeout(cantHearTimer);
  // An answer that arrived late still means this console can hear the link.
  cantHearUnanswered = false;
  cantHearState = "told";
  renderCantHear();
  cantHearTimer = window.setTimeout(resetCantHear, CANT_HEAR_COOLDOWN_MS);
  return true;
}
soundToggle.addEventListener("click", () => {
  setSound(!soundOn);
  log(`sound ${soundOn ? "on" : "off"}`);
  // Belt and braces on iOS: this is a real user gesture, so if anything ever
  // cost the element its playback privilege, turning sound on is the moment to
  // take it back. A rejection here is only logged — the element is usually
  // already playing and this call is a no-op.
  if (soundOn) {
    player.play().then(
      () => {},
      (e: unknown) => log(`player: play() on unmute REJECTED — ${String(e)}`),
    );
  }
});

/// Until a code is typed there is no room to ask, so the full list stands in.
fillLanguages(LISTEN_LANGUAGES, { kind: "enterCode" });
setSound(false);

// Choosing a language chooses the language of the page around it. It also
// changes what the note under the picker has to say, because that note answers
// a question about the CHOICE — applyLanguage re-renders it either way.
langSelect.addEventListener("change", () => {
  pendingSavedLang = null;
  applyLanguage(langSelect.value);
});

codeEntry.addEventListener("input", () => {
  pendingSavedLang = null;
  const room = normalizeRoomCode(codeEntry.value);
  if (room) void refreshLanguages(room);
  renderSavedRooms();
});

// Prefill from the join URL the console shows, so scanning or tapping the link
// is a one-tap join.
const params = new URLSearchParams(location.search);
const fromUrl = params.get("room");
if (fromUrl) {
  codeEntry.value = fromUrl.toUpperCase();
  renderSavedRooms();
}
const langFromUrl = params.get("lang");
if (langFromUrl && LISTEN_LANGUAGES.some((l) => l.code === langFromUrl)) {
  langSelect.value = langFromUrl;
  applyLanguage(langFromUrl);
}
// A scanned QR carries the code, so the room can be asked immediately — the
// congregant sees this service's languages without typing anything. Runs after
// the `lang` prefill above so fillLanguages can preserve that choice when the
// room actually offers it.
const roomFromUrl = fromUrl ? normalizeRoomCode(fromUrl) : null;
if (roomFromUrl) void refreshLanguages(roomFromUrl);

function el2(tag: "div", className: string, text: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

/// Options are labelled in the language's OWN script and spelling, because the
/// person hunting for their language in this list is by definition the person
/// who may not read the one the list is written in. The console's English name
/// is kept on the node for anywhere a fallback is needed.
/// The label is deliberately NOT marked up for an on-demand language. A picker
/// reading "한국어 (not running)" would ask a congregant to weigh an operational
/// detail in a list they are scanning for one thing — the shape of their own
/// script. The difference is said in words, in their language, in the note
/// underneath, at the moment they select it.
function el(tag: "option", value: string, label: string, onDemand = false): HTMLOptionElement {
  const node = document.createElement(tag);
  node.value = value;
  node.textContent = nativeLanguageName(value, label);
  node.dataset["englishName"] = label;
  if (onDemand) node.dataset["onDemand"] = "1";
  return node;
}

/// MARK: Staying connected
///
/// A phone is not a laptop on an ethernet cable. It roams between access
/// points and its radio sleeps when the screen locks, and either one quietly
/// kills the ICE candidate pair the audio was flowing over. With STUN only and
/// no TURN relay there is nothing to fall back to, so the connection does not
/// come back on its own: it goes `disconnected`, then `failed`, and stays.
///
/// Until 2026-08-30 the page then put the join panel back up and waited to be
/// tapped — which is how a congregant spends a service re-joining every few
/// minutes instead of listening (field-reported, 2026-08-30 service). It now
/// rebuilds the connection itself, on the same ladder the console's own engine
/// climbs for the same reason (`planReconnect`, lib/geminiLive.ts): first rung
/// at 0 ms, because the ordinary drop wants the shortest possible hole in the
/// audio, then backing off for the case where the room's wifi is really gone.
///
/// A rebuilt connection needs no fresh tap. The element's playback privilege
/// was granted once, at the first join, and survives being handed a new stream
/// — which is the only reason any of this can happen without the congregant.
let reconnectAttempts = 0;
let reconnectTimer: number | null = null;
/// Which attempt is current. A drop can arrive while an earlier attempt is
/// still polling for its answer, and the loser must not attach a track or move
/// the tally under the winner. Same epoch discipline the console's channels
/// use, and for the same reason.
let joinRun = 0;

/// How long `disconnected` is allowed to be transient before it is treated as
/// the dead candidate pair it usually is. Long enough for WebRTC's own
/// recovery, short enough that nobody misses a paragraph waiting for it.
const DISCONNECT_GRACE_MS = 5000;

function cancelReconnect(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempts = 0;
}

/// The dead connection goes with the attempt, the same way Leave ends one:
/// epoch first, so closing it cannot report itself as one more drop and start
/// the ladder this just climbed off. Until 2026-09-03 the peer and the channel
/// were left behind here, holding their sockets until the next tap happened to
/// replace them.
function endReconnecting(status: StatusKey): void {
  joinRun++;
  captionChannel = null;
  receiver?.close();
  receiver = null;
  setTally("lost");
  setStatus(status);
  showJoin();
}

/// Rebuild, or stop and hand the page back. Giving up is a real outcome rather
/// than a failure to try hard enough: twelve rungs is minutes of a dead room,
/// and past that the person holding the phone is better served by a button they
/// can press than by a word that keeps promising.
function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  const plan = planReconnect(reconnectAttempts);
  if (plan.kind === "giveUp") {
    log(`reconnect: gave up after ${reconnectAttempts} attempts`);
    endReconnecting("failed");
    return;
  }
  reconnectAttempts = plan.attempt;
  setTally("reconnecting");
  log(`reconnect: attempt ${plan.attempt} in ${plan.delayMs} ms`);
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void join({ reconnecting: true }).catch((e: unknown) => {
      log(`reconnect: attempt ${plan.attempt} failed — ${String(e)}`);
      // A seat does not free itself on the ladder's schedule, and every rung
      // would hand the console one more refusal to send. Say so and stop.
      if (e instanceof RoomFull) {
        endReconnecting("roomFull");
        return;
      }
      scheduleReconnect();
    });
  }, plan.delayMs);
}

/// Coming back from a locked screen or another app, with two things to do.
///
/// The captions need a resync: the console skips sending while the text is
/// unchanged, and that skip assumes delivery, so anything missed while this
/// page was away would sit stale until somebody next spoke. Only this side
/// knows it went away.
///
/// And the connection needs looking at. A phone that slept through its own
/// disconnect comes back with a dead peer and a timer that may never have run,
/// so the moment the page is visible again is the moment to rebuild — without
/// waiting out a backoff rung that was scheduled before the screen went dark.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") {
    void syncWakeLock();
    return;
  }
  if (!livePanel.hidden) void syncWakeLock();
  if (captionChannel?.readyState === "open") {
    try {
      const fromId = transcript.lastId;
      captionChannel.send(
        JSON.stringify(fromId !== null ? { resync: true, fromId } : { resync: true }),
      );
      log("captions: asked for a resync after coming back");
    } catch (e) {
      // Nothing to recover: the next spoken words push fresh text anyway.
      log(`captions: resync request failed — ${String(e)}`);
    }
  }
  if (livePanel.hidden) return;
  const state = receiver?.connectionState;
  if (state === "connected" || state === "connecting" || state === "new") return;
  log(`visible again on a ${state ?? "closed"} connection — rebuilding now`);
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  scheduleReconnect();
});

async function join({ reconnecting = false }: { reconnecting?: boolean } = {}): Promise<void> {
  const room = normalizeRoomCode(codeEntry.value);
  if (!room) {
    setStatus("badCode");
    return;
  }
  // Everything below belongs to this attempt. Bumping first means the receiver
  // closed on the next line cannot report its own closure as a drop.
  const run = ++joinRun;
  receiver?.close();
  receiver = null;
  if (!reconnecting) {
    joinBtn.disabled = true;
    setStatus("connecting");
  }
  stopRoomWatch();

  const peer = generatePeerId();
  // STUN only on this side. When the deployment has a relay, the CONSOLE
  // holds the credentials and offers a relay candidate in its answer, and that
  // is enough to reach a phone on isolated wifi or cellular — so a phone never
  // asks for credentials and never waits on anyone before it offers.
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  receiver = pc;
  pc.ontrack = (e) => {
    if (run !== joinRun) return;
    // e.streams is EMPTY when the sender called addTrack without a stream — the
    // track still arrives and decodes, so stats look perfectly healthy while
    // nothing is ever attached to the element. Silent audio and a green
    // measurement: the worst possible failure, and it cost a full test run.
    // Rebuild a stream from the bare track rather than bailing out.
    const stream = e.streams[0] ?? new MediaStream([e.track]);
    log(`track received (${e.streams.length} stream(s), kind=${e.track.kind})`);
    // Swap the silence placeholder for the live stream. src must go first —
    // an element holding both plays the src and ignores srcObject.
    player.loop = false;
    player.removeAttribute("src");
    player.srcObject = stream;
    // A rejection here is logged rather than swallowed: silent audio with no
    // error is indistinguishable from a suspension in the results.
    player.play().then(
      () => log("player: play() resolved"),
      (err: unknown) => log(`player: play() REJECTED — ${String(err)}`),
    );
  };
  pc.onconnectionstatechange = () => {
    if (run !== joinRun) return;
    log(`connection ${pc.connectionState}`);
    setStatusFromConnection(pc.connectionState);
    switch (connectionAction(pc.connectionState, !livePanel.hidden)) {
      case "settled":
        cancelReconnect();
        setTally("connected");
        showListening();
        break;
      // Warn, don't evict: a recovery flips the tally back through "settled".
      // The timer is what stops the warning being the last thing that happens.
      case "watch":
        setTally("reconnecting");
        window.setTimeout(() => {
          if (run !== joinRun || livePanel.hidden) return;
          if (pc.connectionState === "disconnected") scheduleReconnect();
        }, DISCONNECT_GRACE_MS);
        break;
      case "rebuild":
        scheduleReconnect();
        break;
      case "ignore":
        break;
    }
    // "failed" means no path at all: not direct, and not through the
    // console's relay — either the deployment has none, the console is not
    // signed in, or this network blocks even that.
    if (pc.connectionState === "failed") {
      log("FAILED — no route to the console: not on the same wifi, and no relay");
      log("(some networks or firewalls block the relay)");
      // A FIRST join that fails here never reached the live panel, so nothing
      // above rebuilds it — and the button was disabled when the join began
      // and is re-enabled only by a join that throws. This one did not throw:
      // the answer arrived, the connection then failed. Without this the page
      // said "failed" over a dead button until it was reloaded.
      if (livePanel.hidden) {
        if (restorePreviousLanguage("failed")) return;
        joinBtn.disabled = false;
        pc.close();
        if (receiver === pc) receiver = null;
      }
    }
  };
  pc.oniceconnectionstatechange = () => log(`ice ${pc.iceConnectionState}`);

  // recvonly: the phone is a listener and must never be asked for microphone
  // permission. A congregant should not see a mic prompt to hear a sermon.
  pc.addTransceiver("audio", { direction: "recvonly" });

  // Opened HERE, before the offer, and by this side: an answerer cannot add a
  // data section the offer did not carry, so a console-created channel would
  // never be negotiated at all. An older console simply never binds it, and
  // the pane stays on its "not available" line.
  const channel = pc.createDataChannel(CAPTION_CHANNEL);
  captionChannel = channel;
  channel.onopen = () => {
    if (run !== joinRun) return;
    log("captions: channel open");
    // A placeholder only ever replaces a placeholder. On a rebuild the pane
    // still holds the sermon from the last connection, and the console's
    // first push on the new channel carries the current lines anyway — so
    // clearing to "Waiting for the first words…" would blank a reader's page
    // for a second for nothing.
    const wordsOnScreen = captionKey === null && captionNodes.size > 0;
    if (!wordsOnScreen) setCaptionPlaceholder("waiting");
  };
  channel.onmessage = (event) => {
    if (run !== joinRun) return;
    if (noteCantHearAck(event.data)) return;
    applyCaptions(event.data);
  };
  // A new connection may be to a console that has since been updated — and a
  // report still waiting on the OLD connection must not withdraw the link on
  // this one when its timer runs out.
  cantHearUnanswered = false;
  resetCantHear();
  channel.addEventListener("open", renderCantHear);
  channel.addEventListener("close", renderCantHear);
  // An older console never binds the channel. Say so rather than leaving
  // "Connecting the words…" up forever — a reader with no earbuds needs to know
  // the words are not coming, not wait for them.
  window.setTimeout(() => {
    if (run !== joinRun) return;
    if (channel.readyState !== "open" && transcript.size === 0) setCaptionPlaceholder("none");
  }, CAPTION_WAIT_MS);

  await pc.setLocalDescription(await pc.createOffer());
  await iceGathered(pc);
  const sdp = pc.localDescription?.sdp;
  if (!sdp) throw new Error("no local description");

  const language = langSelect.value;
  // Read BEFORE the offer goes out, and carried through the wait: the room
  // watch can refill the picker under a join that is already in flight, and the
  // question this answers is about the language actually asked for.
  const onDemand = selectedIsOnDemand();

  // A 429 from the signalling server is "not now", never "no". The whole
  // congregation shares one address, so a throttle means the room is busy —
  // thirty phones rebuilding after an access-point reboot — not that anything
  // about THIS join has failed. It is waited out here, inside the attempt, so
  // it never reaches the reconnect ladder as a failure and never spends one of
  // its rungs: those are for a network that is gone, and a busy minute is the
  // opposite of that. The wait is the server's own Retry-After when it sent
  // one, and it does not count against the answer deadline below, because the
  // console was never asked during it. Bounded, so a server that refuses for
  // minutes on end is eventually a failure like any other.
  let throttledMs = 0;
  async function waitOutThrottle(e: unknown): Promise<number> {
    const wait = rateLimitWaitMs(e, RATE_LIMIT_WAIT_MS);
    if (wait === null || throttledMs + wait > RATE_LIMIT_PATIENCE_MS) throw e;
    throttledMs += wait;
    log(`signalling busy — waiting ${wait} ms, not counted against this join`);
    await new Promise((r) => setTimeout(r, wait));
    return wait;
  }

  for (;;) {
    if (run !== joinRun) return; // a newer attempt owns the page now
    try {
      await signal.sendOffer(room, peer, sdp, language);
      break;
    } catch (e) {
      await waitOutThrottle(e);
    }
  }
  log(
    `offer sent to room ${room} (${language}${onDemand ? ", on request" : ""})` +
      `${reconnecting ? " [rebuild]" : ""}`,
  );

  // The one place this page says something other than "connecting" while it
  // waits. A feed that has to be started costs the console a socket, a setup
  // handshake and several seconds before its first audio, and a congregant
  // holding a silent phone through that has no way to tell it apart from a
  // phone that is broken. So it is named: their language is being started.
  if (onDemand) setStatus("starting");

  let deadline = Date.now() + ANSWER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (run !== joinRun) return; // a newer attempt owns the page now
    let answer: string | null;
    try {
      answer = await signal.pullAnswer(room, peer);
    } catch (e) {
      deadline += await waitOutThrottle(e);
      continue;
    }
    if (answer === ROOM_FULL_ANSWER) {
      // The console is at its listener limit. Not watched: a seat does not
      // free itself on a schedule, and re-joining on a timer would hand the
      // console a refusal to send every few seconds for the rest of the event.
      if (!reconnecting) offeredRoom = null;
      pc.close();
      if (receiver === pc) receiver = null;
      throw new RoomFull();
    }
    if (answer) {
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      log("answer applied");
      saveRoom(room, language);
      renderSavedRooms();
      return;
    }
    await new Promise((r) => setTimeout(r, ANSWER_POLL_MS));
  }
  // Nobody answered. With a permanent printed code this is the ordinary case —
  // the sign is on the wall all week and the console is only live on Sunday —
  // so it gets its own type rather than reading as a fault, and the room is
  // watched from here so the page notices by itself when the desk goes live.
  //
  // Unless the room WAS open and this was a language it had to start: then the
  // service is running fine and the one thing that failed is this language.
  // Telling that congregant "the service hasn't started yet" would send them
  // looking for a problem that is not there, while the answer they need — pick
  // one of the others — is one sentence away. The console reaches this by
  // refusing (its on-demand ceiling full, in the seconds between the menu being
  // published and this tap) or by a feed that did not come up in time.
  //
  // On a REBUILD none of that applies: the room is already known to be open,
  // this page is already listening, and the ladder above keeps asking rather
  // than handing the phone back to its owner — so it does not also start
  // watching for a room it is mid-conversation with.
  //
  // The room is FORGOTTEN as well as watched. refreshLanguages returns at the
  // top for a room whose languages are already in the picker — right for the
  // congregant retyping a code, wrong for the watch: this join may have been
  // the watch's own, started the moment the room published, and if the console
  // was not ready to answer yet the watch would tick for the rest of the
  // service finding nothing to do. Clearing it makes the next tick re-read the
  // room and, if it is still open, join again (see refreshLanguages).
  if (!reconnecting) {
    offeredRoom = null;
    watchForRoom(room);
  }
  throw new NobodyAnswered(onDemand);
}

class RoomFull extends Error {
  constructor() {
    super("the console is at its listener limit");
    this.name = "RoomFull";
  }
}

class NobodyAnswered extends Error {
  constructor(readonly wasOnDemand: boolean) {
    super("nobody answered — is the console broadcasting this code?");
    this.name = "NobodyAnswered";
  }
}

/// What the page says when a join it started does not end in a connection.
/// Shared by the tap and by the room watch's own join (refreshLanguages), so
/// both fail into the same states.
function joinFailed(e: unknown): void {
  const reason: SwitchFailReason =
    e instanceof RoomFull
      ? "roomFull"
      : e instanceof NobodyAnswered && e.wasOnDemand
        ? "noLanguage"
        : "failed";
  if (restorePreviousLanguage(reason)) return;
  switchFailedReason = null;
  joinBtn.disabled = false;
  const message =
    e instanceof SignalError && e.code === "not_configured"
      ? "server has no signalling store yet"
      : String(e);
  setStatus(
    e instanceof RoomFull
      ? "roomFull"
      : e instanceof NobodyAnswered
      ? e.wasOnDemand
        ? "noLanguage"
        : "notStarted"
      : "failed",
  );
  log(`join failed — ${message}`);
}

joinBtn.addEventListener("click", () => {
  // First, before anything awaits — this is the only moment iOS will grant it.
  unlockPlayback();
  playbackUnlocked = true;
  cancelReconnect();
  void join().catch(joinFailed);
});

codeEntry.addEventListener("keydown", (e) => {
  if (e.key === "Enter") joinBtn.click();
});

// 1-tap native-script bottom sheet: live languages switch immediately after
// verifying room availability (waiting out rate limits); unstarted on-request
// languages highlight first and require an explicit tap on Start listening. If
// the switched stream fails to answer or connect, fallback restores the prior feed.
let switchFeeds: RoomFeed[] = [];
let selectedSwitchCode: string | null = null;
let switchFallback: SwitchFallback | null = null;
let switchFailedReason: SwitchFailReason | null = null;
let switchRequest = 0;

function restorePreviousLanguage(reason: SwitchFailReason): boolean {
  const fb = switchFallback;
  switchFallback = null;
  const matched = planSwitchFallback(
    fb,
    normalizeRoomCode(codeEntry.value) ?? "",
    langSelect.value,
    findLanguageOption,
  );
  if (!matched) {
    switchFailedReason = null;
    return false;
  }
  switchFailedReason = reason;
  langSelect.value = matched;
  applyLanguage(matched);
  cancelReconnect();
  void join().catch(joinFailed);
  return true;
}

function updateSwitchSelection(code: string): void {
  selectedSwitchCode = code;
  for (const el of switchList.querySelectorAll<HTMLButtonElement>(".switch-option")) {
    const selected = el.dataset["code"] === code;
    el.setAttribute("aria-selected", String(selected));
    el.tabIndex = selected ? 0 : -1;
  }
}

function clearSwitchBusy(): void {
  for (const el of switchList.querySelectorAll<HTMLButtonElement>(".switch-option")) {
    el.removeAttribute("aria-busy");
  }
}

function renderSwitchOptions(): void {
  const current = langSelect.value;
  switchList.replaceChildren(
    ...switchFeeds.map((feed) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "switch-option";
      btn.setAttribute("role", "option");
      btn.lang = feed.code;
      btn.dataset["code"] = feed.code;
      const active = selectedSwitchCode ? feed.code === selectedSwitchCode : feed.code === current;
      btn.setAttribute("aria-selected", String(active));
      btn.tabIndex = active ? 0 : -1;

      const nameSpan = document.createElement("span");
      nameSpan.textContent = nativeLanguageName(feed.code, feed.name);
      btn.append(nameSpan);

      if (feed.code === current) {
        const meta = document.createElement("span");
        meta.className = "switch-meta";
        const check = document.createElement("span");
        check.className = "switch-check";
        check.textContent = "✓";
        meta.append(check);
        btn.append(meta);
      }

      btn.addEventListener("click", () => {
        if (feed.code === langSelect.value && !feed.onDemand) {
          languageDialog.close();
          return;
        }
        updateSwitchSelection(feed.code);
        if (feed.onDemand) {
          switchNote.textContent = strings.langNoteOnDemand;
          switchGo.textContent = strings.joinButton;
          switchGo.hidden = false;
          switchGo.disabled = feed.code === langSelect.value;
          return;
        }
        clearSwitchBusy();
        btn.setAttribute("aria-busy", "true");
        switchNote.textContent = strings.statusConnecting;
        unlockPlayback();
        void checkLanguages(feed.code, false);
      });
      return btn;
    }),
  );
}

switchList.addEventListener("keydown", (e) => {
  const opts = Array.from(switchList.querySelectorAll<HTMLButtonElement>(".switch-option"));
  if (opts.length === 0) return;
  const idx = opts.indexOf(document.activeElement as HTMLButtonElement);
  let nextIdx = -1;
  if (e.key === "ArrowDown") nextIdx = idx < 0 ? 0 : (idx + 1) % opts.length;
  else if (e.key === "ArrowUp") nextIdx = idx <= 0 ? opts.length - 1 : idx - 1;
  else if (e.key === "Home") nextIdx = 0;
  else if (e.key === "End") nextIdx = opts.length - 1;
  if (nextIdx >= 0) {
    e.preventDefault();
    const target = opts[nextIdx];
    if (target) {
      for (const opt of opts) opt.tabIndex = opt === target ? 0 : -1;
      target.focus();
    }
  }
});

async function checkLanguages(requested?: string, allowOnDemand = false): Promise<void> {
  const room = normalizeRoomCode(codeEntry.value);
  if (!room || livePanel.hidden) return;
  const request = ++switchRequest;
  const run = joinRun;
  switchGo.disabled = true;
  if (!requested) {
    switchList.hidden = true;
    switchGo.hidden = true;
    switchGo.textContent = strings.joinButton;
    switchNote.textContent = strings.statusConnecting;
  }
  let feeds: RoomFeed[] | null = null;
  let throttledMs = 0;
  for (;;) {
    try {
      feeds = await signal.roomFeeds(room);
      break;
    } catch (e) {
      const wait = rateLimitWaitMs(e, RATE_LIMIT_WAIT_MS);
      if (wait === null || throttledMs + wait > RATE_LIMIT_PATIENCE_MS) {
        feeds = null;
        break;
      }
      throttledMs += wait;
      await new Promise((r) => setTimeout(r, wait));
      if (request !== switchRequest || !languageDialog.open) return;
    }
  }
  clearSwitchBusy();
  if (request !== switchRequest || !languageDialog.open) return;
  if (!feeds || run !== joinRun || room !== normalizeRoomCode(codeEntry.value)) {
    switchNote.textContent = strings.statusFailed;
    switchList.hidden = true;
    switchGo.textContent = strings.retry;
    switchGo.hidden = false;
    switchGo.disabled = false;
    return;
  }

  switchFeeds = feeds;
  const next = requested ? feeds.find((f) => f.code === requested) : undefined;
  if (!next || next.code === langSelect.value || (next.onDemand && !allowOnDemand)) {
    switchList.hidden = false;
    if (next && next.code !== langSelect.value && next.onDemand && !allowOnDemand) {
      selectedSwitchCode = next.code;
      switchNote.textContent = strings.langNoteOnDemand;
      switchGo.textContent = strings.joinButton;
      switchGo.hidden = false;
      switchGo.disabled = false;
    } else {
      selectedSwitchCode = langSelect.value;
      switchGo.hidden = true;
      switchNote.textContent = requested && !next ? strings.statusNoLanguage : "";
    }
    renderSwitchOptions();
    if (!requested) {
      const target =
        switchList.querySelector<HTMLButtonElement>('.switch-option[tabindex="0"]') ??
        switchList.querySelector<HTMLButtonElement>(".switch-option");
      target?.focus();
    }
    return;
  }
  const prevLang = langSelect.value;
  const prevRoom = room;
  leaveRoom();
  switchFallback = { room: prevRoom, lang: prevLang };
  switchFailedReason = null;
  pendingSavedLang = next.code;
  fillLanguages(feeds, roomLangNote(feeds));
  joinBtn.click();
}

languagePicker.addEventListener("click", () => {
  clearSwitchAlert();
  switchFeeds = [];
  selectedSwitchCode = langSelect.value;
  switchList.replaceChildren();
  languageDialog.showModal();
  void checkLanguages();
});
switchCancel.addEventListener("click", () => languageDialog.close());
languageDialog.addEventListener("click", (e) => {
  if (e.target === languageDialog) languageDialog.close();
});
switchGo.addEventListener("click", () => {
  if (switchList.hidden) {
    void checkLanguages();
    return;
  }
  if (!selectedSwitchCode) return;
  unlockPlayback();
  void checkLanguages(selectedSwitchCode, true);
});

leaveBtn.addEventListener("click", () => {
  switchFallback = null;
  switchFailedReason = null;
  leaveRoom();
});
function leaveRoom() {
  // Leaving ends the attempt as well as the connection: bumping the epoch
  // silences the closure this is about to cause, which would otherwise read as
  // a drop and start rebuilding the room the congregant just left.
  joinRun++;
  cancelReconnect();
  captionChannel = null;
  receiver?.close();
  receiver = null;
  // Back to looping silence: the tap renews the element's playback privilege,
  // so a later re-join plays without a fresh unlock dance. Unmuted for the
  // length of the call, for the same reason as unlockPlayback — the privilege
  // granted is the one that was asked for, and the source is silence.
  player.srcObject = null;
  player.src = SILENCE_URL;
  player.loop = true;
  player.muted = false;
  player.play().then(
    () => log("player: re-armed with silence"),
    (e: unknown) => log(`player: re-arm rejected — ${String(e)}`),
  );
  setStatus("left");
  log("left the room");
  showJoin();
}

// iOS does not always fire these, so nothing may depend on them — but when they
// do fire they are the record of a phone being locked, backgrounded, or frozen,
// which is the first question to ask of a connection that dropped.
for (const evt of ["visibilitychange", "pagehide", "pageshow", "freeze", "resume"]) {
  document.addEventListener(evt, () => log(`document: ${evt} (visibility=${document.visibilityState})`));
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js", { scope: "/listen" }).catch((e: unknown) => {
    log(`sw: registration failed — ${String(e)}`);
  });
}

log(`ready — ${navigator.userAgent}`);
