import type { RealtimeEvent } from "../lib/realtimeEvent";

/// The connection core a TranslationChannel drives: one WebRTC session's
/// audio + data channel, behind an interface small enough to fake in tests.
/// (Successor to TranslationSession.Core in the Swift app.)
export interface CoreCallbacks {
  onConnected(): void;
  onDropped(reason: string): void;
  onEvent(event: RealtimeEvent): void;
}

export interface Core {
  connect(clientSecret: string): Promise<void>;
  /** Hold/resume: disable the outgoing track, keep the session alive. */
  setSending(sending: boolean): void;
  /** 0…1, applied to translated-audio playback. */
  setVolume(volume: number): void;
  shutDown(): void;
}

export type CoreFactory = (callbacks: CoreCallbacks) => Core;
