/// Isolate a single input channel of a multi-channel interface down to mono,
/// so the operator can point the translator at exactly the channel the board's
/// aux send lands on (e.g. channel 3 of an 8-in interface). When no channel is
/// selected the raw stream is passed through untouched.
export interface ExtractedInput {
  /// The stream to send to the translation session (raw or isolated mono).
  stream: MediaStream;
  /// Tears down the Web Audio graph (no-op for the pass-through case). The
  /// caller still owns and must stop the original raw stream's tracks.
  close(): void;
}

/// Which channel to actually tap, given what the device turned out to offer.
///
/// A saved channel number outlives the interface it was chosen on. `inputChannel`
/// is one of the settings the church's account syncs to any machine that signs
/// in, while device ids deliberately stay local (lib/consoleConfig.ts explains
/// why), so a console can find itself asked for channel 2 of a laptop's mono
/// microphone. Widening the splitter to reach that channel — which this used to
/// do — produces a channel that exists and carries pure silence: the session
/// runs perfectly, the meter reads nothing, and the room hears nothing. That is
/// the failure mode this console exists to make impossible, so fall back to the
/// first channel and say so out loud.
export function resolveExtractChannel(
  channelIndex: number,
  available: number,
): { index: number; fallbackFrom: number | null } {
  if (channelIndex >= 0 && channelIndex < available) {
    return { index: channelIndex, fallbackFrom: null };
  }
  return { index: 0, fallbackFrom: channelIndex };
}

/// How many channels the input really has, from the sources that can know.
///
/// NOT the source node's `channelCount`. That is the AudioNode mixing
/// attribute — 2 by default, whatever the stream carries — and reading it as
/// the device's width (#33) made channel 3 of an 8-in Dante interface
/// "not on this device": the splitter was built two wide, the desk's send fell
/// back to channel 1, and the engine translated whatever was there. The
/// track's own settings report what the capture actually opened; the console's
/// probe of the device is the fallback when a browser leaves that unset; the
/// node's attribute is the last resort, never the first.
export function availableInputChannels(
  trackChannelCount: number | undefined,
  probedChannelCount: number | undefined,
  nodeChannelCount: number,
): number {
  const positive = (n: number | undefined): n is number =>
    typeof n === "number" && Number.isInteger(n) && n > 0;
  if (positive(trackChannelCount)) return trackChannelCount;
  if (positive(probedChannelCount)) return probedChannelCount;
  return Math.max(1, nodeChannelCount);
}

/// Channels are 0-based in code and 1-based on every surface an operator reads.
function describeFallback(fallbackFrom: number, available: number): string {
  return (
    `input channel ${fallbackFrom + 1} is not on this device ` +
    `(${available} channel${available === 1 ? "" : "s"}) — using channel 1`
  );
}

export function extractInputChannel(
  rawStream: MediaStream,
  channelIndex: number | null,
  /// Where a fallback is reported. Wired to the event log by every caller: a
  /// silent correction would be indistinguishable from the bug it replaces.
  onFallback?: (message: string) => void,
  /// The console's own probe of the device's input width, for browsers whose
  /// track settings do not say (see availableInputChannels).
  probedChannelCount?: number,
): ExtractedInput {
  if (channelIndex === null) {
    return { stream: rawStream, close: () => {} };
  }

  const context = new AudioContext();
  const source = context.createMediaStreamSource(rawStream);
  const available = availableInputChannels(
    rawStream.getAudioTracks()[0]?.getSettings().channelCount,
    probedChannelCount,
    source.channelCount,
  );
  const { index, fallbackFrom } = resolveExtractChannel(channelIndex, available);
  if (fallbackFrom !== null) onFallback?.(describeFallback(fallbackFrom, available));

  const splitter = context.createChannelSplitter(available);
  source.connect(splitter);

  const destination = context.createMediaStreamDestination();
  // Route the chosen channel (a splitter output) into the mono destination.
  splitter.connect(destination, Math.min(index, splitter.numberOfOutputs - 1), 0);

  return {
    stream: destination.stream,
    close: () => {
      try {
        source.disconnect();
        splitter.disconnect();
      } catch {
        /* already torn down */
      }
      void context.close().catch(() => {});
    },
  };
}
