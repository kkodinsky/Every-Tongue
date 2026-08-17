/// Turns the OpenAI engine's remote WebRTC audio into one stable MediaStream
/// that listeners' phones can be fed from.
///
/// The engine plays translated audio by putting the peer connection's remote
/// stream on the shared <audio> element — nothing flows through the
/// OutputRouter, so the router tap that serves the routed feeds carries pure
/// silence on this engine (the church test of 2026-08-09: phones connected,
/// heard nothing). This is the missing tap: remote stream → source → gain →
/// MediaStreamDestination, connected to NOTHING else. The house path stays the
/// <audio> element alone, so the tap can fail without silencing the room —
/// the same strictly-additive rule ListenerBroadcast lives by.
///
/// One instance outlives every session rotation. Rotation replaces the peer
/// connection and with it the remote stream, but a listener's peer connection
/// holds whatever track it was handed at join — a feed that IS the remote
/// stream would go dead at the first rotation, ~55 minutes into a service.
/// setSource() swaps the graph's input instead, while `stream` (what listeners
/// hold) never changes identity.
///
/// Chromium quirk this leans on: a remote WebRTC track only delivers audio
/// into WebAudio while some media element is consuming it. The engine's own
/// <audio> element does exactly that, so this class deliberately does not.
export class RemoteStreamTap {
  private readonly context: AudioContext;
  private readonly gain: GainNode;
  private readonly dest: MediaStreamAudioDestinationNode;
  private source: MediaStreamAudioSourceNode | null = null;
  private currentSource: MediaStream | null = null;
  private resumeOnGesture: (() => void) | null = null;

  /// Construct INSIDE the operator's Go Live click: an AudioContext born
  /// outside a user gesture starts suspended, which here means every phone
  /// silent with nothing logged. `context` is injectable for tests only.
  constructor(context?: AudioContext) {
    this.context = context ?? new AudioContext();
    void this.context.resume().catch(() => {});
    // Chrome can still park the context later (autoplay policy, background
    // tab). Any interaction is a valid moment to recover — same recovery the
    // OutputRouter uses.
    this.resumeOnGesture = () => void this.context.resume().catch(() => {});
    for (const evt of ["pointerdown", "keydown"]) {
      document.addEventListener(evt, this.resumeOnGesture);
    }
    this.gain = this.context.createGain();
    this.dest = this.context.createMediaStreamDestination();
    this.gain.connect(this.dest);
  }

  /// What listeners are fed. Stable for the life of the tap — safe to hand to
  /// a peer connection that will outlive rotations.
  get stream(): MediaStream {
    return this.dest.stream;
  }

  /// Point the tap at the current session's remote stream. Called on every
  /// (re)connect and rotation; a repeat of the same stream is a no-op.
  setSource(stream: MediaStream): void {
    if (stream === this.currentSource) return;
    this.source?.disconnect();
    this.source = this.context.createMediaStreamSource(stream);
    this.source.connect(this.gain);
    this.currentSource = stream;
  }

  /// Listeners follow the operator's volume — one control for the room and
  /// the phones, matching the router taps (which sit after the feed gain).
  setVolume(volume: number): void {
    this.gain.gain.value = Math.max(0, Math.min(volume, 1));
  }

  close(): void {
    if (this.resumeOnGesture) {
      for (const evt of ["pointerdown", "keydown"]) {
        document.removeEventListener(evt, this.resumeOnGesture);
      }
      this.resumeOnGesture = null;
    }
    this.source?.disconnect();
    this.source = null;
    this.currentSource = null;
    this.gain.disconnect();
    void this.context.close().catch(() => {});
  }
}
