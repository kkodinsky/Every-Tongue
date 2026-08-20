# The iOS client, and why it is gone

Removed 2026-08-20, at commit `HEAD~` of the branch that made Gemini the only
engine. Recoverable in full with `git log --all -- Sources`.

## What it was

The original product: a SwiftUI iOS app that captured the sound desk's feed,
sent it to OpenAI's realtime translation model over WebRTC, and played the
translated speech to a listener's headphones. `Sources/Translation/` held the
session, the transport, and the client-secret fetch; `Sources/Audio/` held the
capture and playback path.

## Why it went

Three reasons, and the third is the one that settled it.

1. **Nobody was using it.** The web operator console replaced it for the church,
   and the iOS client had no users.
2. **It could not authenticate.** Its bearer token was a literal in
   `AppConfig.swift`, so it was published in this repository's git history when
   the project went open source. The remedy was deleting `APP_BEARER_TOKEN` from
   the deployment (2026-08-17), which made every published copy inert — the app
   had been unable to start a session since.
3. **Its engine no longer exists.** The console became bring-your-own-key only
   on 2026-08-19, deleting the `/api/client-secret` endpoint the app called, and
   the OpenAI engine itself was removed on 2026-08-20. The app was an OpenAI
   Realtime client end to end. There was nothing left for it to talk to.

## The two findings worth keeping

Both cost real time to discover, and neither is obvious from the outside.

**A2DP playback needs a custom `RTCAudioDevice`.** WebRTC's default iOS audio
device forces the `playAndRecord` category with `allowBluetoothA2DP` unavailable
in practice, so translated speech came out of a listener's Bluetooth headphones
at call quality — thin and mono — instead of A2DP. The fix was implementing
`RTCAudioDevice` over `AVAudioEngine`
(`Sources/Audio/AVEngineRTCAudioDevice.swift`) so the app owned the session
configuration rather than inheriting WebRTC's. Verified on device 2026-07-18
that configuring the category alone was insufficient; the session had to be
reconfigured *and* reactivated.

**The debugger crashed every launch pre-`main`.** On the test device's iOS
version, lldb's injected bootstrap aborted in `_xpc_early_init` before `main`
ran. `debugEnabled: false` in the scheme (`project.yml`) was baked in so
`xcodegen generate` could not resurrect it.

The longer records stay in `docs/superpowers/plans/2026-07-17-translation-milestone.md`
and `docs/superpowers/specs/2026-07-17-translation-milestone-design.md`.

## If an iOS client is ever wanted again

Do not restore this one. It is built around a token server that no longer
exists, for an engine the project no longer runs. The shape that matches the
current design is the console's: the church's own API key, entered on the
device, talking straight to the provider — with no server of ours in the path.
