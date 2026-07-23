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

export function extractInputChannel(
  rawStream: MediaStream,
  channelIndex: number | null,
): ExtractedInput {
  if (channelIndex === null) {
    return { stream: rawStream, close: () => {} };
  }

  const context = new AudioContext();
  const source = context.createMediaStreamSource(rawStream);
  const channels = Math.max(source.channelCount, channelIndex + 1);
  const splitter = context.createChannelSplitter(channels);
  source.connect(splitter);

  const destination = context.createMediaStreamDestination();
  // Route the chosen channel (a splitter output) into the mono destination.
  splitter.connect(destination, Math.min(channelIndex, splitter.numberOfOutputs - 1), 0);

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
