// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * One dictation session inside the voice engine child.
 *
 * Ported from Minnow `server/voice/engine/listen-session.js` (27dca8151).
 *
 * Audio (16 kHz mono) goes through Silero VAD in 32 ms windows. While an
 * utterance is open, the audio heard so far is re-decoded about every 400 ms
 * of audio and sent as a partial. When the VAD closes the utterance, that
 * segment is decoded once more and sent as final, with word times when asked.
 * Parakeet is an offline model: decoding whole utterances keeps its accuracy,
 * where fixed-size chunks would roughly double the error rate.
 *
 * With no decoder, each closed utterance is sent as a `segment` with its
 * samples instead (kept from Minnow for provider dictation; Wayward does not
 * use it today).
 *
 * Pure apart from the VAD and decoder it is given, so tests drive it with fakes.
 */

export const SAMPLE_RATE = 16_000;
export const VAD_WINDOW = 512;
/** Audio kept before the VAD fires, so a partial starts at the first word. */
const LOOKBACK_SAMPLES = Math.round(0.5 * SAMPLE_RATE);
export const DEFAULT_PARTIAL_EVERY_MS = 400;
/** A partial needs at least this much audio to be worth decoding. */
const MIN_PARTIAL_SAMPLES = SAMPLE_RATE * 0.25;
/**
 * Audio from before the VAD's segment that a final decode also gets. The VAD
 * opens a segment once speech is likely, which can be just after a soft onset:
 * the "s" of "stop" is cut and the model hears "top". Partials already start
 * up to LOOKBACK_SAMPLES earlier, so without this a final could hear less than
 * the partial before it.
 */
export const FINAL_PREROLL_SAMPLES = Math.round(0.2 * SAMPLE_RATE);
/** Silence put around a final decode: Parakeet clips words that start or end at the edge of its input. */
export const FINAL_PAD_SAMPLES = Math.round(0.25 * SAMPLE_RATE);

export interface SpeechSegment {
  start: number;
  samples: Float32Array;
}

export interface VadLike {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  front(enableExternalBuffer?: boolean): SpeechSegment;
  pop(): void;
  flush(): void;
}

export interface DecodeResult {
  text?: string;
  tokens?: string[];
  timestamps?: number[];
  durations?: number[];
}

export interface WordTime {
  t: number;
  w: string;
}

export type SessionEvent =
  /** The VAD opened an utterance (speech started). `t0` in ms of session audio. */
  | { type: 'speech'; utterance: number; t0: number }
  /** `tail`: the text is only the last moments of a long utterance (heard for "stop"), not all of it. */
  | { type: 'partial'; utterance: number; text: string; tail?: boolean }
  /** `voice`: the speaker's voiceprint for this utterance, when a speaker model is loaded and it was long enough. */
  | { type: 'final'; utterance: number; text: string; t0: number; t1: number; words?: WordTime[]; voice?: Float32Array; focused?: boolean }
  | { type: 'segment'; utterance: number; t0: number; t1: number; samples: Float32Array }
  | { type: 'done' }
  | { type: 'error'; message: string };

export type Decoder = (samples: Float32Array) => Promise<DecodeResult>;
/** A voiceprint for one utterance's audio, or null (no speaker model, or too short to tell). */
export type Embedder = (samples: Float32Array) => Promise<Float32Array | null>;
/**
 * The user's parts of an utterance where another voice is heard too, joined
 * (with a little silence between), or null when it isn't such a mix.
 */
export type Focuser = (samples: Float32Array) => Promise<Float32Array | null>;

export interface ListenSessionOptions {
  vad: VadLike;
  decode?: Decoder | null;
  embed?: Embedder | null;
  focus?: Focuser | null;
  emit: (event: SessionEvent) => void;
  words?: boolean;
  partialEveryMs?: number;
}

/**
 * Partials for whole utterances ('all'), only their first moments ('head',
 * enough to hear a wake word), or the first moments and then only the latest
 * ones ('tail': while Wayward works, so a "stop" said into someone else's long
 * utterance is heard at once, at a bounded cost).
 */
export type PartialMode = 'all' | 'head' | 'tail';
/** In 'head' and 'tail' mode, whole-utterance partials stop this far into an utterance. */
export const HEAD_PARTIAL_SAMPLES = Math.round(1.6 * SAMPLE_RATE);
/** In 'tail' mode, past the head, partials decode only this much of the latest audio. */
export const TAIL_PARTIAL_SAMPLES = Math.round(2 * SAMPLE_RATE);

const toMs = (samples: number): number => Math.round((samples / SAMPLE_RATE) * 1000);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Words with their start times from a transducer result. A token that starts
 * with a space starts a word; others (subwords, punctuation, apostrophes) join
 * the word before them.
 */
export function wordsFromResult(result: DecodeResult, offsetMs: number): WordTime[] {
  const tokens = Array.isArray(result.tokens) ? result.tokens : [];
  const times = Array.isArray(result.timestamps) ? result.timestamps : [];
  const words: WordTime[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? '';
    const t = offsetMs + Math.round((Number(times[i]) || 0) * 1000);
    const startsWord = /^\s/.test(token) || words.length === 0;
    const text = token.replace(/^\s+/, '');
    if (!text) continue;
    if (startsWord) words.push({ t, w: text });
    else words[words.length - 1].w += text;
  }
  return words.filter((word) => /[\p{L}\p{N}]/u.test(word.w));
}

/** Silence on both sides, as a final decode gets. */
function padded(samples: Float32Array): Float32Array {
  const out = new Float32Array(FINAL_PAD_SAMPLES + samples.length + FINAL_PAD_SAMPLES);
  out.set(samples, FINAL_PAD_SAMPLES);
  return out;
}

/** Int16 PCM to float samples in [-1, 1]. */
export function int16ToFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) out[i] = pcm[i] / 32768;
  return out;
}

export class ListenSession {
  readonly vad: VadLike;
  readonly decode: Decoder | null;
  readonly embed: Embedder | null;
  readonly focus: Focuser | null;
  readonly emit: (event: SessionEvent) => void;
  readonly words: boolean;
  readonly partialEverySamples: number;
  /** Samples not yet handed to the VAD (fewer than one window). */
  pending = new Float32Array(0);
  /** Samples handed to the VAD since the session began. */
  fed = 0;
  /** Recent audio, from `bufferStart` (absolute sample index) to `fed`. */
  buffer = new Float32Array(SAMPLE_RATE * 4);
  bufferLength = 0;
  bufferStart = 0;
  open = false;
  openStart = 0;
  lastFinalEnd = 0;
  utterance = 0;
  sinceLastPartial = 0;
  partialBusy = false;
  lastPartialText = '';
  partialMode: PartialMode = 'all';
  /** True once the VAD has detected speech at least once. */
  heardSpeech = false;
  /** Finals emitted with non-empty text. */
  finals = 0;
  /** Decodes run one at a time, so finals arrive in order and after their partials. */
  chain: Promise<void> = Promise.resolve();
  cancelled = false;
  stopped = false;

  constructor(options: ListenSessionOptions) {
    this.vad = options.vad;
    this.decode = options.decode ?? null;
    this.embed = options.embed ?? null;
    this.focus = options.focus ?? null;
    this.emit = options.emit;
    this.words = options.words ?? false;
    const every = options.partialEveryMs ?? DEFAULT_PARTIAL_EVERY_MS;
    this.partialEverySamples = Math.round((every / 1000) * SAMPLE_RATE);
  }

  accept(samples: Float32Array): void {
    if (this.stopped || this.cancelled || !samples.length) return;
    let input = samples;
    if (this.pending.length) {
      input = new Float32Array(this.pending.length + samples.length);
      input.set(this.pending);
      input.set(samples, this.pending.length);
    }
    let offset = 0;
    while (input.length - offset >= VAD_WINDOW) {
      this.feedWindow(input.subarray(offset, offset + VAD_WINDOW));
      offset += VAD_WINDOW;
    }
    this.pending = input.slice(offset);
  }

  /** Finish: flush the VAD, decode what is left, then emit `done`. */
  async stop(): Promise<void> {
    if (this.stopped || this.cancelled) return;
    if (this.pending.length) {
      const last = new Float32Array(VAD_WINDOW);
      last.set(this.pending);
      this.pending = new Float32Array(0);
      this.feedWindow(last);
    }
    this.stopped = true;
    try {
      this.vad.flush();
      this.drainSegments();
    } catch (error) {
      this.emit({ type: 'error', message: messageOf(error) });
    }
    await this.chain;
    if (!this.cancelled) this.emit({ type: 'done' });
  }

  /** Drop everything; nothing more is emitted. */
  cancel(): void {
    this.cancelled = true;
  }

  feedWindow(window: Float32Array): void {
    this.vad.acceptWaveform(window);
    this.append(window);
    this.fed += window.length;
    if (this.vad.isDetected() && !this.open) this.openUtterance();
    this.drainSegments();
    if (this.open) {
      this.sinceLastPartial += window.length;
      if (this.sinceLastPartial >= this.partialEverySamples) this.schedulePartial();
    } else {
      this.trimBuffer(this.fed - LOOKBACK_SAMPLES);
    }
  }

  openUtterance(): void {
    this.open = true;
    this.heardSpeech = true;
    this.openStart = Math.max(this.lastFinalEnd, this.fed - LOOKBACK_SAMPLES, this.bufferStart);
    this.sinceLastPartial = 0;
    this.lastPartialText = '';
    this.emit({ type: 'speech', utterance: this.utterance, t0: toMs(this.openStart) });
  }

  setPartialMode(mode: PartialMode): void {
    this.partialMode = mode;
    // Catch up at once when switching to full partials mid-utterance.
    if (mode === 'all' && this.open) this.schedulePartial();
  }

  drainSegments(): void {
    while (!this.vad.isEmpty()) {
      const segment = this.vad.front(false);
      this.vad.pop();
      this.heardSpeech = true;
      this.finalize({ start: segment.start, samples: Float32Array.from(segment.samples) });
    }
  }

  finalize(segment: SpeechSegment): void {
    const utterance = this.utterance;
    this.utterance += 1;
    const end = segment.start + segment.samples.length;
    // Taken before the buffer is trimmed below, and never from the utterance before.
    const audio = this.withPreroll(segment, this.lastFinalEnd);
    this.lastFinalEnd = Math.max(this.lastFinalEnd, end);
    this.open = false;
    this.lastPartialText = '';
    if (this.vad.isDetected() && !this.stopped) this.openUtterance();
    this.trimBuffer(this.open ? this.openStart : this.fed - LOOKBACK_SAMPLES);
    const t0 = toMs(segment.start);
    const t1 = toMs(end);
    this.enqueue(async () => {
      if (!this.decode) {
        this.emit({ type: 'segment', utterance, t0, t1, samples: segment.samples });
        return;
      }
      // Someone else talked in this utterance too: transcribe only the user's parts.
      const focused = this.focus ? await this.focus(segment.samples).catch(() => null) : null;
      const heard = focused ? padded(focused) : audio.samples;
      const result = await this.decode(heard);
      const text = String(result?.text ?? '').trim();
      // An empty final still tells listeners the utterance closed (a cough, noise).
      const event: SessionEvent = { type: 'final', utterance, text, t0, t1 };
      if (focused) event.focused = true;
      else if (this.words && text) event.words = wordsFromResult(result, toMs(audio.start) - toMs(FINAL_PAD_SAMPLES));
      if (this.embed && text) {
        const voice = await this.embed(focused ?? segment.samples).catch(() => null);
        if (voice) event.voice = voice;
      }
      if (text) this.finals += 1;
      this.emit(event);
    });
  }

  /**
   * The segment for a final decode: up to FINAL_PREROLL_SAMPLES of the audio
   * just before it (not before `notBefore`, the end of the last utterance),
   * with silence on both sides.
   */
  withPreroll(segment: SpeechSegment, notBefore: number): { start: number; samples: Float32Array } {
    const from = Math.max(segment.start - FINAL_PREROLL_SAMPLES, notBefore, this.bufferStart) - this.bufferStart;
    const to = Math.min(segment.start - this.bufferStart, this.bufferLength);
    const lead = from >= 0 && to > from ? this.buffer.subarray(from, to) : new Float32Array(0);
    const samples = new Float32Array(FINAL_PAD_SAMPLES + lead.length + segment.samples.length + FINAL_PAD_SAMPLES);
    samples.set(lead, FINAL_PAD_SAMPLES);
    samples.set(segment.samples, FINAL_PAD_SAMPLES + lead.length);
    return { start: segment.start - lead.length, samples };
  }

  schedulePartial(): void {
    if (!this.decode || this.partialBusy || this.stopped) return;
    const pastHead = this.fed - this.openStart > HEAD_PARTIAL_SAMPLES;
    if (this.partialMode === 'head' && pastHead) return;
    const tail = this.partialMode === 'tail' && pastHead;
    this.sinceLastPartial = 0;
    const utterance = this.utterance;
    const start = tail ? Math.max(this.openStart, this.fed - TAIL_PARTIAL_SAMPLES) : this.openStart;
    const from = Math.max(start, this.bufferStart) - this.bufferStart;
    const samples = this.buffer.slice(from, this.bufferLength);
    if (samples.length < MIN_PARTIAL_SAMPLES) return;
    this.partialBusy = true;
    const decode = this.decode;
    this.enqueue(async () => {
      try {
        if (utterance !== this.utterance || !this.open) return;
        const result = await decode(samples);
        const text = String(result?.text ?? '').trim();
        if (utterance !== this.utterance || !text || text === this.lastPartialText) return;
        this.lastPartialText = text;
        this.emit(tail ? { type: 'partial', utterance, text, tail: true } : { type: 'partial', utterance, text });
      } finally {
        this.partialBusy = false;
      }
    });
  }

  enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(async () => {
      if (this.cancelled) return;
      try {
        await task();
      } catch (error) {
        if (!this.cancelled) this.emit({ type: 'error', message: messageOf(error) });
      }
    });
  }

  append(window: Float32Array): void {
    if (this.bufferLength + window.length > this.buffer.length) {
      const grown = new Float32Array(Math.max(this.buffer.length * 2, this.bufferLength + window.length));
      grown.set(this.buffer.subarray(0, this.bufferLength));
      this.buffer = grown;
    }
    this.buffer.set(window, this.bufferLength);
    this.bufferLength += window.length;
  }

  /** Forget audio before absolute sample `keepFrom`. */
  trimBuffer(keepFrom: number): void {
    const drop = Math.min(this.bufferLength, Math.max(0, keepFrom - this.bufferStart));
    if (drop <= 0) return;
    this.buffer.copyWithin(0, drop, this.bufferLength);
    this.bufferLength -= drop;
    this.bufferStart += drop;
  }
}
