// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Speech recognition benchmark: WER, decode time and memory per dictation model.
 *
 *   node eval/stt/bench.ts [--threads 2,4] [--hotwords-score 3] [--model name=dir ...] [--only name,...] [--keep]
 *
 * Generates desktop-agent commands with macOS `say -o x.aiff` + `afconvert`
 * (16 kHz mono 16-bit WAV) in several English voices, plus noisy copies
 * (pink noise at 10 dB SNR, and a second voice talking underneath at ~12 dB),
 * plus non-speech clips an always-on mic will hand the recognizer (three
 * voices talking over each other, pink noise, clicks), then loads each model in its own child process with the recognizer config
 * of packages/voice/src/engine/child.ts (copied, not imported) and reports:
 *
 * - words (and hotwords) produced from the non-speech clips: biasing that
 *   is too strong turns noise into "Safari."
 * - WER per condition, with hotwords (as the app runs: native biasing at
 *   `--hotwords-score`, default 3 like engine-host.ts, then correctHotwords)
 *   and without
 * - final decode time per utterance (mean, p90) and real-time factor
 * - "partials" cost: decoder-busy seconds per second of speech when the growing
 *   utterance is re-decoded every 400 ms plus once at the end, as
 *   listen-session.ts does during an always-on mic
 * - load time, RSS after load and peak RSS (resourceUsage().maxRSS)
 *
 * Default models: the installed 0.6B (`<data>/models/speech/dictation-en-0.6b`)
 * and the 110M (Wayward's `dictation-en`, else Minnow's). Results are written
 * to eval/results/stt/<date>-<time>.json.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { correctHotwords, encodeHotwords, parseTokens } from '../../packages/voice/src/hotwords.ts';
import { DICTATION_EN_06B, DICTATION_EN_110M, waywardDictationDir, minnowDictationDir } from '../../packages/voice/src/models.ts';
import { parseWav } from '../../packages/voice/src/pcm.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_RATE = 16_000;
const PARTIAL_EVERY_MS = 400;
const MIN_PARTIAL_SAMPLES = SAMPLE_RATE * 0.25;

/** What the app biases toward: "Wayward" plus the names of installed apps. */
const HOTWORDS = [
  'Wayward', 'Safari', 'Slack', 'Spotify', 'Figma', 'Obsidian', 'Xcode', 'Finder', '1Password',
  'Visual Studio Code', 'System Settings', 'Notes', 'Terminal', 'Mail', 'Calendar', 'Messages',
];

/** [spoken text, reference]. References are normalized like hypotheses (see normalize). */
const UTTERANCES: Array<[string, string]> = [
  ['Wayward, open Safari and search for flights to Lisbon.', 'wayward open safari and search for flights to lisbon'],
  ["Email Dana that I'm running late.", "email dana that i'm running late"],
  ['Hey Wayward, set a timer for 25 minutes.', 'hey wayward set a timer for 25 minutes'],
  ['Open Visual Studio Code, Slack, and Spotify.', 'open visual studio code slack and spotify'],
  ['Send a message to Priya saying the meeting moved to 3:30.', 'send a message to priya saying the meeting moved to 3 30'],
  ['Move the Q4 budget spreadsheet to the Finance folder.', 'move the q4 budget spreadsheet to the finance folder'],
  ['Wayward, close all Finder windows except Downloads.', 'wayward close all finder windows except downloads'],
  ["Schedule a call with Siobhan O'Connor next Tuesday at 10 AM.", "schedule a call with siobhan o'connor next tuesday at 10 am"],
  ['Open System Settings and turn on Do Not Disturb.', 'open system settings and turn on do not disturb'],
  ['Reply to Marcus: sounds good, see you at 7.', 'reply to marcus sounds good see you at 7'],
  ['Search my Notes for the WiFi password.', 'search my notes for the wifi password'],
  ['Wayward, take a screenshot and paste it into Figma.', 'wayward take a screenshot and paste it into figma'],
  ['Open Xcode, Terminal, Obsidian, and 1Password.', 'open xcode terminal obsidian and 1password'],
  ["What's on my calendar tomorrow afternoon?", "what's on my calendar tomorrow afternoon"],
  ['Call Joaquin at 415 555 0142.', 'call joaquin at 4155550142'],
  ['Scroll down and click the blue Submit button.', 'scroll down and click the blue submit button'],
];
const VOICES = ['Samantha', 'Daniel', 'Karen', 'Moira', 'Rishi'];
const NOISE_VOICE = 'Samantha';
const CROWD = [
  ['Daniel', 'I told him the train was late again this morning and nobody seemed to know why.'],
  ['Karen', 'We should probably book the restaurant before the weekend fills up completely.'],
  ['Rishi', 'The documentation for the new release is still missing a few of the examples.'],
  ['Moira', 'Honestly the weather has been lovely all week, apart from that one storm.'],
] as const;
const BABBLE_TEXT =
  'The quarterly numbers came in higher than we expected, so the team is going out for lunch on Friday, and everyone is welcome to join.';

// ── Text normalization and WER ──────────────────────────────────────────────

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** Lower case, no punctuation (apostrophes kept), number words as digits, adjacent digit runs joined. */
export function normalize(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/(\d)[:\-.,](?=\d)/g, '$1 ')
    .replace(/\b([ap])\.m\./g, '$1m')
    .replace(/(\d)([ap]m)\b/g, '$1 $2')
    .replace(/\bwi[\s-]+fi\b/g, 'wifi')
    .replace(/\be[\s-]+mail\b/g, 'email')
    .replace(/-/g, ' ')
    .replace(/[^\p{L}\p{N}'\s]+/gu, ' ')
    .replace(/(^|\s)'|'(\s|$)/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const numeric: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const ones = ONES.indexOf(w);
    const tens = TENS.indexOf(w);
    if (ones >= 0) numeric.push(String(ones));
    else if (tens >= 2) {
      const next = ONES.indexOf(words[i + 1] ?? '');
      if (next >= 1 && next <= 9) {
        numeric.push(String(tens * 10 + next));
        i += 1;
      } else numeric.push(String(tens * 10));
    } else if (w === 'oh' && /^\d+$/.test(numeric.at(-1) ?? '')) numeric.push('0');
    else numeric.push(w);
  }
  const out: string[] = [];
  for (const w of numeric) {
    if (/^\d+$/.test(w) && /^\d+$/.test(out.at(-1) ?? '')) out[out.length - 1] += w;
    else out.push(w);
  }
  return out;
}

function editOps(ref: string[], hyp: string[]): number {
  const d = Array.from({ length: ref.length + 1 }, (_, i) => [i, ...new Array<number>(hyp.length).fill(0)]);
  for (let j = 0; j <= hyp.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= ref.length; i += 1) {
    for (let j = 1; j <= hyp.length; j += 1) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    }
  }
  return d[ref.length][hyp.length];
}

// ── Corpus ──────────────────────────────────────────────────────────────────

interface Clip {
  id: string;
  condition: string;
  wav: string;
  ref: string;
  seconds: number;
}

function sayToWav(text: string, voice: string, file: string): Int16Array {
  const aiff = file.replace(/\.wav$/, '.aiff');
  execFileSync('/usr/bin/say', ['-v', voice, '-o', aiff, '--', text]);
  execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, file]);
  fs.rmSync(aiff);
  const wav = parseWav(fs.readFileSync(file));
  if (wav.sampleRate !== SAMPLE_RATE || wav.channels !== 1) throw new Error(`${file}: expected 16 kHz mono`);
  return wav.samples;
}

function writeWav(file: string, samples: Int16Array): void {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.byteLength, 40);
  fs.writeFileSync(file, Buffer.concat([header, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]));
}

const rms = (x: ArrayLike<number>): number => {
  let s = 0;
  for (let i = 0; i < x.length; i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
};

/** Deterministic pink-ish noise (Paul Kellet's filter over a seeded LCG). */
function pinkNoise(n: number, seed = 1): Float32Array {
  let state = seed >>> 0;
  const rand = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  const out = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < n; i += 1) {
    const w = rand();
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    out[i] = b0 + b1 + b2 + w * 0.1848;
  }
  return out;
}

/** Mix `noise` under `speech` at `snrDb` (measured on the speech's own RMS). */
function mix(speech: Int16Array, noise: ArrayLike<number>, snrDb: number): Int16Array {
  const gain = rms(speech) / Math.max(1e-9, rms(noise)) / 10 ** (snrDb / 20);
  const out = new Int16Array(speech.length);
  for (let i = 0; i < speech.length; i += 1) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(speech[i] + gain * noise[i % noise.length])));
  }
  return out;
}

/** 300 ms before and 400 ms after, about what the VAD lookback and hangover give a segment. */
function pad(pcm: Int16Array): Int16Array {
  const out = new Int16Array(pcm.length + Math.round(0.7 * SAMPLE_RATE));
  out.set(pcm, Math.round(0.3 * SAMPLE_RATE));
  return out;
}

function buildCorpus(dir: string): Clip[] {
  fs.mkdirSync(dir, { recursive: true });
  const clips: Clip[] = [];
  const add = (id: string, condition: string, ref: string, pcm: Int16Array) => {
    const wav = path.join(dir, `${id}.wav`);
    writeWav(wav, pcm);
    clips.push({ id, condition, wav, ref, seconds: pcm.length / SAMPLE_RATE });
  };
  const babble = sayToWav(BABBLE_TEXT, 'Daniel', path.join(dir, 'babble.wav'));
  UTTERANCES.forEach(([spoken, ref], u) => {
    for (const voice of VOICES) {
      const pcm = pad(sayToWav(spoken, voice, path.join(dir, `raw-${u}-${voice}.wav`)));
      add(`u${u}-${voice}`, 'clean', ref, pcm);
      if (voice === NOISE_VOICE) {
        add(`u${u}-${voice}-pink10`, 'pink noise 10 dB', ref, mix(pcm, pinkNoise(pcm.length, u + 1), 10));
        add(`u${u}-${voice}-babble12`, 'babble 12 dB', ref, mix(pcm, babble, 12));
      }
    }
  });
  // Non-speech for an always-on mic (reference empty): a crowd of three voices, noise, clicks.
  const crowd = CROWD.map(([voice, text], i) => sayToWav(text, voice, path.join(dir, `crowd-${i}.wav`)));
  for (let k = 0; k < 4; k += 1) {
    const parts = [crowd[k], crowd[(k + 1) % 4], crowd[(k + 2) % 4]];
    const n = Math.min(...parts.map((p) => p.length), 4 * SAMPLE_RATE);
    const out = new Int16Array(n);
    for (let i = 0; i < n; i += 1) out[i] = Math.round((parts[0][i] + parts[1][(i + 4000) % parts[1].length] + parts[2][(i + 9000) % parts[2].length]) / 3);
    add(`crowd-${k}`, 'non-speech', '', out);
  }
  for (let k = 0; k < 2; k += 1) {
    const noise = pinkNoise(3 * SAMPLE_RATE, 100 + k);
    add(`pink-${k}`, 'non-speech', '', Int16Array.from(noise, (x) => Math.round(x * 2000)));
  }
  const clicks = new Int16Array(3 * SAMPLE_RATE);
  for (let at = 1000; at < clicks.length - 200; at += 2600 + ((at * 7) % 1900)) {
    for (let i = 0; i < 160; i += 1) clicks[at + i] = Math.round(12000 * Math.exp(-i / 20) * (i % 2 ? 1 : -1));
  }
  add('clicks-0', 'non-speech', '', clicks);
  return clips;
}

// ── Worker: one model, one thread count ─────────────────────────────────────

interface SherpaStream {
  acceptWaveform(wave: { samples: Float32Array; sampleRate: number }): void;
}
interface SherpaRecognizer {
  createStream(hotwords?: string): SherpaStream;
  decodeAsync(stream: SherpaStream): Promise<{ text?: string }>;
}

interface WorkerResult {
  model: string;
  threads: number;
  hotwordsScore: number;
  loadMs: number;
  rssAfterLoadMb: number;
  peakRssMb: number;
  clips: Array<{ id: string; condition: string; ref: string; hyp: string; hypNoHotwords: string; ms: number; seconds: number; partialCpuMs?: number }>;
}

async function worker(model: string, dir: string, threads: number, hotwordsScore: number, corpusFile: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const sherpa = require('sherpa-onnx-node') as { OfflineRecognizer: { createAsync(config: unknown): Promise<SherpaRecognizer> } };
  const file = (name: string) => path.join(dir, name);
  const t0 = performance.now();
  // Same config as packages/voice/src/engine/child.ts getRecognizer().
  const rec = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: file('encoder.int8.onnx'), decoder: file('decoder.int8.onnx'), joiner: file('joiner.int8.onnx') },
      tokens: file('tokens.txt'),
      numThreads: threads,
      provider: 'cpu',
      debug: 0,
      modelType: 'nemo_transducer',
    },
    decodingMethod: 'modified_beam_search',
    maxActivePaths: 4,
    hotwordsScore,
  });
  const loadMs = performance.now() - t0;
  const rssAfterLoadMb = process.memoryUsage().rss / 1e6;
  const hotwords = encodeHotwords(HOTWORDS, parseTokens(fs.readFileSync(file('tokens.txt'), 'utf8')));
  const decode = async (samples: Float32Array, withHotwords = true) => {
    const stream = withHotwords && hotwords ? rec.createStream(hotwords) : rec.createStream();
    stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
    return ((await rec.decodeAsync(stream)).text ?? '').trim();
  };

  const clips: Clip[] = JSON.parse(fs.readFileSync(corpusFile, 'utf8'));
  // Warm-up decode (first-run allocations are not decode time).
  await decode(new Float32Array(SAMPLE_RATE));
  const out: WorkerResult['clips'] = [];
  for (const clip of clips) {
    const pcm = parseWav(fs.readFileSync(clip.wav)).samples;
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i += 1) samples[i] = pcm[i] / 32768;
    const started = performance.now();
    const hyp = correctHotwords(await decode(samples), HOTWORDS);
    const ms = performance.now() - started;
    const hypNoHotwords = await decode(samples, false);
    let partialCpuMs: number | undefined;
    if (clip.condition === 'clean' && clip.id.endsWith(NOISE_VOICE)) {
      // listen-session: re-decode the audio so far every 400 ms, then a final decode.
      const step = (PARTIAL_EVERY_MS / 1000) * SAMPLE_RATE;
      const t = performance.now();
      for (let end = step; end < samples.length; end += step) {
        if (end >= MIN_PARTIAL_SAMPLES) await decode(samples.subarray(0, end));
      }
      await decode(samples);
      partialCpuMs = performance.now() - t;
    }
    out.push({ id: clip.id, condition: clip.condition, ref: clip.ref, hyp, hypNoHotwords, ms, seconds: clip.seconds, partialCpuMs });
  }
  const result: WorkerResult = {
    model,
    threads,
    hotwordsScore,
    loadMs,
    rssAfterLoadMb,
    peakRssMb: (process.resourceUsage().maxRSS * 1024) / 1e6,
    clips: out,
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// ── Parent ──────────────────────────────────────────────────────────────────

function runWorker(model: string, dir: string, threads: number, hotwordsScore: number, corpusFile: string): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker', model, dir, String(threads), String(hotwordsScore), corpusFile], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) reject(new Error(`${model} worker exited ${code}`));
      else resolve(JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as WorkerResult);
    });
  });
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
};

const HOTWORD_KEYS = new Set(HOTWORDS.flatMap((h) => normalize(h)));

/** Words, and hotword words, produced from clips with nothing to transcribe. */
function falseWords(clips: WorkerResult['clips'], key: 'hyp' | 'hypNoHotwords'): string {
  const words = clips.flatMap((c) => normalize(c[key]));
  return `${words.length}/${words.filter((w) => HOTWORD_KEYS.has(w)).length}`;
}

function wer(clips: WorkerResult['clips'], key: 'hyp' | 'hypNoHotwords'): number {
  let errors = 0;
  let words = 0;
  for (const c of clips) {
    const ref = normalize(c.ref);
    errors += editOps(ref, normalize(c[key]));
    words += ref.length;
  }
  return errors / Math.max(1, words);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === '--worker') {
    await worker(argv[1], argv[2], Number(argv[3]), Number(argv[4]), argv[5]);
    return;
  }
  const valueOf = (name: string) => argv.flatMap((a, i) => (a === `--${name}` ? [argv[i + 1]] : []));
  const threadsList = (valueOf('threads')[0] ?? '2,4').split(',').map(Number);
  const scores = (valueOf('hotwords-score')[0] ?? '3').split(',').map(Number);
  const dataDir = process.env.WAYWARD_DATA_DIR ?? path.join(os.homedir(), 'Library/Application Support/Wayward');
  const models = new Map<string, string>();
  const small = [waywardDictationDir(dataDir, DICTATION_EN_110M), minnowDictationDir()].find((d) => fs.existsSync(path.join(d, 'tokens.txt')));
  if (small) models.set('110M', small);
  const large = waywardDictationDir(dataDir, DICTATION_EN_06B);
  if (fs.existsSync(path.join(large, 'tokens.txt'))) models.set('0.6B v2', large);
  for (const spec of valueOf('model')) {
    const at = spec.indexOf('=');
    models.set(spec.slice(0, at), spec.slice(at + 1));
  }
  const only = valueOf('only')[0]?.split(',');
  if (only) for (const name of [...models.keys()]) if (!only.includes(name)) models.delete(name);
  if (!models.size) throw new Error('No dictation models found; install one or pass --model name=dir');

  const tmp = fs.mkdtempSync(path.join(process.env.WAYWARD_TEST_TMP ?? os.tmpdir(), 'wayward-stt-bench-'));
  console.log(`# corpus in ${tmp}`);
  const clips = buildCorpus(tmp);
  const corpusFile = path.join(tmp, 'corpus.json');
  fs.writeFileSync(corpusFile, JSON.stringify(clips));
  const speech = clips.reduce((n, c) => n + c.seconds, 0);
  console.log(`# ${clips.length} clips, ${speech.toFixed(0)} s of audio, voices ${VOICES.join(', ')}; ${os.cpus()[0]?.model}, ${Math.round(os.totalmem() / 2 ** 30)} GB`);

  const results: WorkerResult[] = [];
  for (const [name, dir] of models) {
    for (const threads of threadsList) {
      for (const score of scores) {
        console.log(`# ${name}, ${threads} threads, hotwords score ${score}: ${dir}`);
        results.push(await runWorker(name, dir, threads, score, corpusFile));
      }
    }
  }

  const conditions = [...new Set(clips.filter((c) => c.ref).map((c) => c.condition))];
  const header = ['model', 'thr', 'hw score', ...conditions.map((c) => `WER ${c} (no hw)`), 'WER all (no hw)', 'non-speech words/hotwords (no hw)', 'final ms mean', 'final ms p90', 'RTF', 'partials busy s/s', 'load s', 'RSS load MB', 'RSS peak MB'];
  const rows = results.map((r) => {
    const partial = r.clips.filter((c) => c.partialCpuMs !== undefined);
    const partialRate = partial.reduce((n, c) => n + (c.partialCpuMs ?? 0), 0) / 1000 / partial.reduce((n, c) => n + c.seconds, 0);
    const speechClips = r.clips.filter((c) => c.ref);
    const nonSpeech = r.clips.filter((c) => !c.ref);
    const ms = speechClips.map((c) => c.ms);
    const rtf = ms.reduce((a, b) => a + b, 0) / 1000 / speechClips.reduce((n, c) => n + c.seconds, 0);
    return [
      r.model,
      String(r.threads),
      String(r.hotwordsScore),
      ...conditions.map((cond) => {
        const subset = r.clips.filter((c) => c.condition === cond);
        return `${pct(wer(subset, 'hyp'))} (${pct(wer(subset, 'hypNoHotwords'))})`;
      }),
      `${pct(wer(speechClips, 'hyp'))} (${pct(wer(speechClips, 'hypNoHotwords'))})`,
      `${falseWords(nonSpeech, 'hyp')} (${falseWords(nonSpeech, 'hypNoHotwords')})`,
      (ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(0),
      quantile(ms, 0.9).toFixed(0),
      rtf.toFixed(3),
      partialRate.toFixed(3),
      (r.loadMs / 1000).toFixed(1),
      r.rssAfterLoadMb.toFixed(0),
      r.peakRssMb.toFixed(0),
    ];
  });

  // Errors by utterance for the first thread setting, to see what each model gets wrong.
  const first = results.filter((r) => r.threads === threadsList[0]);
  console.log('\nMisrecognized (normalized hypothesis differs from reference):');
  for (const r of first) {
    for (const c of r.clips) {
      if (normalize(c.hyp).join(' ') !== normalize(c.ref).join(' ')) console.log(`  [${r.model} hw ${r.hotwordsScore}] ${c.id}: ${c.hyp}`);
    }
  }
  console.log(`\n| ${header.join(' | ')} |\n|${header.map(() => '---').join('|')}|`);
  for (const row of rows) console.log(`| ${row.join(' | ')} |`);

  const outDir = path.join(here, '..', 'results', 'stt');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`);
  fs.writeFileSync(outFile, JSON.stringify({ machine: { cpu: os.cpus()[0]?.model, memGB: Math.round(os.totalmem() / 2 ** 30) }, header, rows, results }, null, 1));
  console.log(`\n# wrote ${path.relative(process.cwd(), outFile)}`);
  if (!argv.includes('--keep')) fs.rmSync(tmp, { recursive: true, force: true });
}

await main();
