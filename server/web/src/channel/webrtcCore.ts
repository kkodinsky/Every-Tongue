import { parseRealtimeEvent } from "../lib/realtimeEvent";
import { createNoiseGate, type NoiseGate } from "../lib/noiseGate";
import { captureConstraintsFor } from "./audioDevices";
import { extractInputChannel, type ExtractedInput } from "./channelExtract";
import type { Core, CoreCallbacks, CoreFactory } from "./core";
import { exchangeSDP } from "./transport";

/// Browser WebRTC implementation of Core: mic capture from the chosen input
/// device, one peer connection to OpenAI, translated audio into an <audio>
/// element sunk to the chosen output device. Deliberately thin — everything
/// with behavior lives in TranslationChannel and is unit-tested there.
export interface WebRTCCoreOptions {
  inputDeviceId: string | null;
  /** 0-based channel to isolate, or null for the device's default down-mix. */
  inputChannel: number | null;
  /** The device's channel count, so capture can request all channels first. */
  inputChannelCount: number;
  outputDeviceId: string | null;
  audioElement: HTMLAudioElement;
  /** Surfaced so the UI can hang a VU meter analyser off the live capture. */
  onLocalStream?: (stream: MediaStream) => void;
  /**
   * Reads the CURRENT input gate floor in dBFS (null = off). A getter, not a
   * value: this factory's options outlive any one core — rotation and
   * reconnect build fresh cores from them — and a snapshot would resurrect a
   * stale floor while the UI shows the current setting.
   */
  getNoiseFloorDb?: () => number | null;
  /** Surfaces the live gate handle so the store can move the floor live. */
  onGate?: (gate: NoiseGate) => void;
  /**
   * Gate problems (creation failure, mid-service suspension) reported here so
   * they reach the on-screen event log — the OpenAI engine has no diag channel
   * of its own, and a console-only warning is invisible in the booth.
   */
  onGateError?: (message: string) => void;
  /**
   * The remote (translated) stream, surfaced every time a (re)connect or
   * rotation replaces it, so the listener tap can follow the swap while
   * phones keep the stream object they joined with.
   */
  onRemoteStream?: (stream: MediaStream) => void;
}

export function makeWebRTCCoreFactory(options: WebRTCCoreOptions): CoreFactory {
  return (callbacks) => new WebRTCCore(options, callbacks);
}

class WebRTCCore implements Core {
  private peer: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private extracted: ExtractedInput | null = null;
  private gate: NoiseGate | null = null;
  /// Set at the start of shutDown() so the self-inflicted "closed" state
  /// change from our own peer.close() doesn't re-enter the channel's
  /// reconnect logic (same cascade guard as the Swift core).
  private isShutDown = false;

  constructor(
    private readonly options: WebRTCCoreOptions,
    private readonly callbacks: CoreCallbacks,
  ) {}

  async connect(clientSecret: string): Promise<void> {
    const rawStream = await navigator.mediaDevices.getUserMedia(
      await captureConstraintsFor(this.options.inputDeviceId, this.options.inputChannelCount),
    );
    // shutDown() during the await above ran before these tracks existed and
    // could not stop them — do it here, and reject so the superseded
    // connection attempt is abandoned rather than resumed.
    if (this.isShutDown) {
      for (const track of rawStream.getTracks()) track.stop();
      throw new Error("core shut down while opening the microphone");
    }
    this.localStream = rawStream;
    // Isolate the chosen input channel to mono (pass-through when none set).
    // A channel this device doesn't have is reported down the same path as a
    // gate failure — both are input problems the booth must be able to read.
    this.extracted = extractInputChannel(rawStream, this.options.inputChannel, (message) =>
      this.options.onGateError?.(message),
    );
    // The meter shows the isolated channel PRE-gate, so the operator can see
    // signal that the gate is (correctly) holding back.
    this.options.onLocalStream?.(this.extracted.stream);
    // Gate between extraction and the peer connection; ungated on failure —
    // the same trade the routed engines make (lose the gate, never the service).
    let stream = this.extracted.stream;
    try {
      this.gate = await createNoiseGate(
        stream,
        this.options.getNoiseFloorDb?.() ?? null,
        (message) => this.options.onGateError?.(message),
      );
    } catch (e) {
      if (!this.isShutDown) {
        const message = `input gate unavailable, running ungated: ${String(e)}`;
        console.warn(`[webrtc] ${message}`);
        this.options.onGateError?.(message);
      }
    }
    // shutDown() during gate construction saw gate === null and couldn't
    // close it — this context is ours to unwind.
    if (this.isShutDown) {
      this.gate?.close();
      this.gate = null;
      throw new Error("core shut down while building the input gate");
    }
    if (this.gate) {
      stream = this.gate.stream;
      this.options.onGate?.(this.gate);
    }

    const peer = new RTCPeerConnection();
    this.peer = peer;

    peer.onconnectionstatechange = () => {
      switch (peer.connectionState) {
        case "connected":
          this.callbacks.onConnected();
          break;
        case "disconnected":
        case "failed":
        case "closed":
          if (!this.isShutDown) this.callbacks.onDropped(`Connection ${peer.connectionState}`);
          break;
      }
    };

    peer.ontrack = (event) => {
      const element = this.options.audioElement;
      const remote = event.streams[0] ?? new MediaStream([event.track]);
      element.srcObject = remote;
      this.options.onRemoteStream?.(remote);
      const sinkId = this.options.outputDeviceId;
      if (sinkId && "setSinkId" in element) {
        void element.setSinkId(sinkId).catch(() => {
          // Sink selection failing (device unplugged mid-connect) still beats
          // silence: fall through to the default output and let the operator
          // see the routing in diagnostics.
        });
      }
      void element.play().catch(() => {
        // Autoplay only blocks without a user gesture; Go Live is one, so
        // this is unreachable in the normal flow.
      });
    };

    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("No audio track from the selected input device");
    // addTrack's sendrecv m-line carries the translated audio back on the
    // same transceiver; OpenAI answers with its ICE candidates (no trickle).
    peer.addTrack(track, stream);

    const dataChannel = peer.createDataChannel("oai-events");
    dataChannel.onmessage = (event) => {
      this.callbacks.onEvent(parseRealtimeEvent(event.data as string | ArrayBuffer));
    };

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const answer = await exchangeSDP(offer.sdp ?? "", clientSecret);
    await peer.setRemoteDescription({ type: "answer", sdp: answer });
  }

  setSending(sending: boolean): void {
    for (const track of this.localStream?.getAudioTracks() ?? []) {
      track.enabled = sending;
    }
  }

  setVolume(volume: number): void {
    this.options.audioElement.volume = Math.max(0, Math.min(volume, 1));
  }

  shutDown(): void {
    this.isShutDown = true;
    this.peer?.close();
    this.peer = null;
    // Tear down the gate, then the channel-extraction graph, then stop
    // capture explicitly — a dangling track keeps the mic indicator on (and
    // on iOS kept billing running; same courtesy here).
    this.gate?.close();
    this.gate = null;
    this.extracted?.close();
    this.extracted = null;
    for (const track of this.localStream?.getTracks() ?? []) track.stop();
    this.localStream = null;
    this.options.audioElement.srcObject = null;
  }
}
