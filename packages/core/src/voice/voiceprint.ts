// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The user's voiceprint: tells their voice from other people's.
 *
 * Each utterance the speaker model hears long enough (≥ 0.8 s) comes with an
 * embedding (TitaNet small, 192 numbers). Wayward learns the user's voice
 * passively, from commands that are surely theirs: ones given with the talk
 * hotkey or by name. Later, where no name is needed (a conversation, an
 * answer to a question), an utterance that is clearly someone else's voice is
 * not taken as a command.
 *
 * Until a few commands are learned every verdict is 'unknown' and nothing is
 * dropped. The thresholds lean toward 'unknown': dropping the user's own
 * words is worse than letting a stray sentence through.
 *
 * Stored at `<dataDir>/voiceprint.json`; it never leaves this computer.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { VoiceVerdict } from './listener.ts';

export const VOICEPRINT = {
  /** Commands learned before verdicts start (two are enough: on the Mac the user's later sentences scored 0.87+). */
  minSamples: 2,
  /** Most recent commands kept (the voice drifts with mics and rooms). */
  maxSamples: 24,
  /**
   * Below this similarity to the user's voice: someone else. Measured on a Mac
   * (eval/voice/isolation.ts, two system voices): the user's own sentences
   * scored 0.86–0.93, another voice 0.15–0.24.
   */
  other: 0.35,
  /** At or above: the user. Between: can't tell. */
  user: 0.5,
  /** A command by name is learned only if it sounds like the user (someone else may use the name). */
  enrollByName: 0.35,
};

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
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

function unit(v: ArrayLike<number>): number[] {
  let n = 0;
  for (let i = 0; i < v.length; i += 1) n += v[i] * v[i];
  const k = n ? 1 / Math.sqrt(n) : 0;
  return Array.from(v, (x) => Math.round(x * k * 1e5) / 1e5);
}

export class Voiceprint {
  private samples: number[][] = [];
  private centroid: number[] | null = null;
  private readonly file: string | null;
  private readonly log: (message: string) => void;

  constructor(opts: { file?: string | null; log?: (message: string) => void } = {}) {
    this.file = opts.file ?? null;
    this.log = opts.log ?? (() => {});
    this.load();
  }

  /** Enough of the user's voice learned to judge. */
  get ready(): boolean {
    return this.samples.length >= VOICEPRINT.minSamples;
  }

  get size(): number {
    return this.samples.length;
  }

  /** The learned voice for the speech engine (it transcribes only the user's parts of a mixed utterance), or null. */
  forEngine(): { centroid: number[]; other: number; user: number } | null {
    return this.ready && this.centroid ? { centroid: this.centroid, other: VOICEPRINT.other, user: VOICEPRINT.user } : null;
  }

  /** Similarity of a voiceprint to the user's voice, or null before it is learned. */
  score(voice: ArrayLike<number>): number | null {
    if (!this.ready || !this.centroid) return null;
    return cosine(voice, this.centroid);
  }

  verdict(voice: ArrayLike<number>): VoiceVerdict {
    const s = this.score(voice);
    if (s === null) return 'unknown';
    if (s >= VOICEPRINT.user) return 'user';
    return s < VOICEPRINT.other ? 'other' : 'unknown';
  }

  /**
   * Learn from a command. `strong`: it came by hotkey or name, so it is the
   * user unless it sounds clearly unlike them. Otherwise it must already sound
   * like them (keeps up with a new mic without learning a guest's voice).
   */
  enroll(voices: ArrayLike<number>[], strong: boolean): void {
    let added = 0;
    for (const v of voices) {
      const s = this.score(v);
      if (s !== null && s < (strong ? VOICEPRINT.enrollByName : VOICEPRINT.user)) continue;
      this.samples.push(unit(v));
      added += 1;
    }
    if (!added) return;
    if (this.samples.length > VOICEPRINT.maxSamples) this.samples.splice(0, this.samples.length - VOICEPRINT.maxSamples);
    const wasReady = this.ready && this.samples.length - added >= VOICEPRINT.minSamples;
    this.update();
    this.save();
    if (this.ready && !wasReady) this.log('voice: learned your voice; other voices nearby are ignored in a conversation');
  }

  reset(): void {
    this.samples = [];
    this.centroid = null;
    if (this.file) fs.rmSync(this.file, { force: true });
  }

  private update(): void {
    if (!this.samples.length) {
      this.centroid = null;
      return;
    }
    const dim = this.samples[0].length;
    const c = new Array<number>(dim).fill(0);
    for (const s of this.samples) for (let i = 0; i < dim; i += 1) c[i] += s[i] ?? 0;
    this.centroid = unit(c);
  }

  private load(): void {
    if (!this.file) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { v?: number; samples?: number[][] };
      if (data?.v === 1 && Array.isArray(data.samples)) {
        const dim = data.samples[0]?.length ?? 0;
        this.samples = data.samples.filter((s) => Array.isArray(s) && s.length === dim && s.every(Number.isFinite)).slice(-VOICEPRINT.maxSamples);
        this.update();
      }
    } catch {
      // none yet, or unreadable: start fresh
    }
  }

  private save(): void {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, samples: this.samples }), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      this.log(`voice: could not save the voiceprint: ${(error as Error).message}`);
    }
  }
}
