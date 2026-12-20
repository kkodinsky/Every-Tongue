/// WAV in, WAV out, and the 16 kHz mono PCM the Live API takes.

import { Resampler } from "../web/src/lib/resample";

export const INPUT_RATE = 16000;

export interface Pcm {
  samples: Float32Array;
  rate: number;
}

/// A WAV file as mono float samples at the file's own rate.
///
/// Reads 16-, 24- and 32-bit integer PCM and 32-bit float, any channel count
/// (mixed down). Anything else is refused with the ffmpeg line that fixes it,
/// rather than decoded wrongly into noise the model would then be scored on.
export function decodeWav(buf: Buffer, name = "file"): Pcm {
  const convert = "convert it with: ffmpeg -i in.ext -ac 1 -ar 16000 -c:a pcm_s16le out.wav";
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error(`${name} is not a WAV file; ${convert}`);
  }
  let pos = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === "fmt ") {
      if (body + 16 > buf.length) break;
      let format = buf.readUInt16LE(body);
      // WAVE_FORMAT_EXTENSIBLE keeps the real format in the sub-format GUID.
      if (format === 0xfffe && size >= 26 && body + 26 <= buf.length) format = buf.readUInt16LE(body + 24);
      fmt = {
        format,
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      if (!fmt) throw new Error(`${name}: WAV has data before fmt`);
      const { format, channels, rate, bits } = fmt;
      const integer = format === 1 && (bits === 16 || bits === 24 || bits === 32);
      const float = format === 3 && bits === 32;
      if ((!integer && !float) || channels < 1 || rate < 1) {
        throw new Error(`${name}: unsupported WAV (format ${format}, ${bits}-bit, ${channels} ch); ${convert}`);
      }
      const width = bits / 8;
      // A streamed WAV can declare a size of 0 or 0xFFFFFFFF; read to the end.
      const available = Math.min(size === 0 || size === 0xffffffff ? Infinity : size, buf.length - body);
      const frames = Math.floor(available / (width * channels));
      const mono = new Float32Array(frames);
      for (let f = 0; f < frames; f++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
          const at = body + width * (f * channels + c);
          if (float) sum += buf.readFloatLE(at);
          else if (bits === 16) sum += buf.readInt16LE(at) / 0x8000;
          else if (bits === 24) sum += buf.readIntLE(at, 3) / 0x800000;
          else sum += buf.readInt32LE(at) / 0x80000000;
        }
        mono[f] = sum / channels;
      }
      return { samples: mono, rate };
    }
    pos = body + size + (size % 2);
  }
  throw new Error(`${name}: WAV has no data chunk`);
}

/// Any rate → 16 kHz, through the console's own windowed-sinc resampler, so a
/// 48 kHz desk recording is band-limited before it is decimated instead of
/// aliasing into the band the model listens in.
export function toInputRate(pcm: Pcm): Float32Array {
  return resample(pcm.samples, pcm.rate, INPUT_RATE);
}

/// Samples at one rate → the same sound at another. An engine that takes a
/// rate other than 16 kHz is fed through this, so every engine hears the same
/// recording and none is handed a worse copy of it.
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const resampler = new Resampler(from, to);
  const head = resampler.process(samples);
  // The filter holds back its lookahead; a little silence pushes it out.
  const tail = resampler.process(new Float32Array(64));
  const out = new Float32Array(head.length + tail.length);
  out.set(head, 0);
  out.set(tail, head.length);
  const expected = Math.round((samples.length * to) / from);
  return out.subarray(0, Math.min(out.length, expected));
}

export function floatToPcm16(samples: Float32Array): Buffer {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    pcm.writeInt16LE(Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), i * 2);
  }
  return pcm;
}

/// PCM16 mono → a WAV file's bytes.
export function encodeWav(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
