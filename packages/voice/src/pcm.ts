/** Small PCM helpers shared by the host, the tests and callers. */

export const SAMPLE_RATE = 16_000;

/** Root-mean-square level of Int16 PCM, in [0, 1] (full-scale square wave = 1). */
export function rmsInt16(pcm: Int16Array): number {
  if (!pcm.length) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 1) {
    const v = pcm[i] / 32768;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / pcm.length));
}

/** Join Int16 chunks into one array, skipping the first `from` samples. */
export function concatInt16(chunks: readonly Int16Array[], from = 0): Int16Array {
  const length = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Int16Array(Math.max(0, length - from));
  let at = 0;
  let skip = from;
  for (const chunk of chunks) {
    if (skip >= chunk.length) {
      skip -= chunk.length;
      continue;
    }
    const part = skip ? chunk.subarray(skip) : chunk;
    skip = 0;
    const room = out.length - at;
    if (room <= 0) break;
    out.set(part.length > room ? part.subarray(0, room) : part, at);
    at += Math.min(part.length, room);
  }
  return out;
}

export interface PcmAudio {
  sampleRate: number;
  channels: number;
  /** Interleaved when channels > 1. */
  samples: Int16Array;
}

/**
 * Read 16-bit PCM from a RIFF/WAVE file (any extra chunks, such as the JUNK
 * and FLLR chunks `say` writes, are skipped). Little-endian only.
 */
export function parseWav(data: Uint8Array): PcmAudio {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = (at: number) => String.fromCharCode(data[at], data[at + 1], data[at + 2], data[at + 3]);
  if (data.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a RIFF/WAVE file');
  let at = 12;
  let format: { audioFormat: number; channels: number; sampleRate: number; bits: number } | null = null;
  while (at + 8 <= data.byteLength) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ') {
      format = {
        audioFormat: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      if (!format) throw new Error('WAVE data before fmt chunk');
      if (format.audioFormat !== 1 || format.bits !== 16) throw new Error('Only 16-bit integer PCM is supported');
      const length = Math.min(size, data.byteLength - body) & ~1;
      const samples = new Int16Array(length / 2);
      for (let i = 0; i < samples.length; i += 1) samples[i] = view.getInt16(body + i * 2, true);
      return { sampleRate: format.sampleRate, channels: format.channels, samples };
    }
    at = body + size + (size & 1);
  }
  throw new Error('WAVE file has no data chunk');
}
