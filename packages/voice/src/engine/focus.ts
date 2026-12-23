/**
 * The user's parts of an utterance where someone else is heard too.
 *
 * The VAD closes an utterance only after a pause, so a TV or a person talking
 * nearby can run into the user's command and become one utterance; the
 * dictation model then writes down mostly the other voice. With the user's
 * voiceprint, short windows of the utterance are scored for who is speaking
 * (a "personal VAD"); when both the user and a clearly different voice are
 * heard, only the user's stretches are transcribed.
 *
 * Talk that overlaps the user's at the same moment is not separated: that
 * needs target-speaker extraction (docs/PLAN.md, voice match).
 */

import { SAMPLE_RATE } from './listen-session.ts';

export interface FocusVoiceprint {
  centroid: ArrayLike<number>;
  /** Below this similarity: someone else. */
  other: number;
  /** At or above: the user (for a whole utterance; windows are shorter, so they use the midpoint). */
  user: number;
}

export const FOCUS = {
  /** Shorter utterances aren't checked. */
  minSamples: Math.round(2.5 * SAMPLE_RATE),
  windowSamples: Math.round(1.5 * SAMPLE_RATE),
  hopSamples: Math.round(0.5 * SAMPLE_RATE),
  /** Long utterances step further, to keep the cost flat (~1 embedding per 0.75 s). */
  longHopSamples: Math.round(0.75 * SAMPLE_RATE),
  longSamples: 8 * SAMPLE_RATE,
  /** Frames for finding the quiet moment where the voice changes. */
  frameSamples: Math.round(0.02 * SAMPLE_RATE),
  /** Silence between joined stretches. */
  gapSamples: Math.round(0.2 * SAMPLE_RATE),
};

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export type WindowEmbedder = (samples: Float32Array) => Promise<ArrayLike<number> | null>;

/** Who speaks in each window: 'user', 'other' or '?' (for logs and tests). */
export async function scoreWindows(samples: Float32Array, embed: WindowEmbedder, vp: FocusVoiceprint): Promise<{ start: number; end: number; score: number; who: 'user' | 'other' | '?' }[]> {
  const win = FOCUS.windowSamples;
  const hop = samples.length > FOCUS.longSamples ? FOCUS.longHopSamples : FOCUS.hopSamples;
  const starts: number[] = [];
  for (let s = 0; s + win <= samples.length; s += hop) starts.push(s);
  const lastStart = samples.length - win;
  if (lastStart > (starts.at(-1) ?? -1)) starts.push(lastStart);
  const mid = (vp.other + vp.user) / 2;
  const out: { start: number; end: number; score: number; who: 'user' | 'other' | '?' }[] = [];
  for (const start of starts) {
    const e = await embed(samples.subarray(start, start + win));
    if (!e) continue;
    const score = cosine(e, vp.centroid);
    out.push({ start, end: start + win, score, who: score >= mid ? 'user' : score < vp.other ? 'other' : '?' });
  }
  return out;
}

/**
 * The user's stretches of `samples`, joined, when the utterance mixes the
 * user and another voice; null otherwise (all one voice, too short, or no
 * window clearly the user's).
 */
export async function focusUser(samples: Float32Array, embed: WindowEmbedder, vp: FocusVoiceprint): Promise<Float32Array | null> {
  if (samples.length < FOCUS.minSamples) return null;
  const windows = await scoreWindows(samples, embed, vp);
  const user = windows.filter((w) => w.who === 'user');
  const others = windows.filter((w) => w.who === 'other').length;
  // Mixed: the user somewhere, and someone else in at least two windows (one could be a fluke).
  if (!user.length || others < 2) return null;
  // Where the voice changes is somewhere between the middle of the last window
  // that is mostly one voice and the middle of the next that is mostly the
  // other; cut there at the quietest moment, so a window that straddles the
  // change doesn't bring in the other voice's words.
  const mid = (w: { start: number; end: number }) => Math.round((w.start + w.end) / 2);
  const spans: [number, number][] = [];
  let i = 0;
  while (i < windows.length) {
    if (windows[i].who !== 'user') {
      i += 1;
      continue;
    }
    let j = i;
    while (j + 1 < windows.length && windows[j + 1].who === 'user') j += 1;
    const before = windows[i - 1];
    const after = windows[j + 1];
    const a = before ? quietest(samples, mid(before), mid(windows[i])) : 0;
    const b = after ? quietest(samples, mid(windows[j]), mid(after)) : samples.length;
    const last = spans.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else if (b > a) spans.push([a, b]);
    i = j + 1;
  }
  if (!spans.length) return null;
  const total = spans.reduce((n, [a, b]) => n + (b - a), 0) + FOCUS.gapSamples * (spans.length - 1);
  if (total >= samples.length * 0.95) return null;
  const out = new Float32Array(total);
  let at = 0;
  for (const [i, [a, b]] of spans.entries()) {
    if (i) at += FOCUS.gapSamples;
    out.set(samples.subarray(a, b), at);
    at += b - a;
  }
  return out;
}

/** The quietest point between `from` and `to` (20 ms frames; ties go to the middle). */
export function quietest(samples: Float32Array, from: number, to: number): number {
  const f = FOCUS.frameSamples;
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(samples.length, Math.max(from, to));
  if (hi - lo < f) return Math.round((lo + hi) / 2);
  const centre = (lo + hi) / 2;
  let best = lo;
  let bestEnergy = Infinity;
  for (let s = lo; s + f <= hi; s += f) {
    let e = 0;
    for (let k = s; k < s + f; k += 1) e += samples[k] * samples[k];
    const at = s + f / 2;
    if (e < bestEnergy - 1e-9 || (Math.abs(e - bestEnergy) <= 1e-9 && Math.abs(at - centre) < Math.abs(best - centre))) {
      bestEnergy = e;
      best = Math.round(at);
    }
  }
  return best;
}
