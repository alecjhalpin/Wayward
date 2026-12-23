// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Probe: can a small keyword spotter hear "stop, stop" said over someone
 * else talking, where the dictation model only writes down the louder talker?
 *
 * sherpa-onnx's English KWS (zipformer, GigaSpeech, 3.3M params, Apache-2.0)
 * runs streaming over the same mixes as eval/voice/isolation.ts scene 3,
 * at several thresholds, and over plain talk for false alarms.
 *
 *   node eval/voice/stop-kws.ts --kws <dir of sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01>
 *       [--user Samantha] [--other Daniel]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parseWav } from '../../packages/voice/src/pcm.ts';

const WIN = process.platform === 'win32';
const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const KWS = arg('kws', '');
const USER = arg('user', WIN ? 'Microsoft Zira Desktop' : 'Samantha');
const OTHER = arg('other', WIN ? 'Microsoft David Desktop' : 'Daniel');
const RATE = 16000;
if (!KWS || !fs.existsSync(path.join(KWS, 'tokens.txt'))) {
  console.error('pass --kws <model dir>');
  process.exit(1);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-kws-'));
let n = 0;
function tts(voice: string, text: string): Float32Array {
  const file = path.join(tmp, `${n++}.wav`);
  if (WIN) {
    const ps = [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      `$s.SelectVoice('${voice.replace(/'/g, "''")}')`,
      `$s.SetOutputToWaveFile('${file.replace(/'/g, "''")}', (New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, ([System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen), ([System.Speech.AudioFormat.AudioChannel]::Mono)))`,
      `$s.Speak('${text.replace(/'/g, "''")}')`,
      '$s.Dispose()',
    ].join('; ');
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps]);
  } else {
    execFileSync('/usr/bin/say', ['-v', voice, '-o', file, '--data-format=LEI16@16000', '--', text]);
  }
  return Float32Array.from(parseWav(fs.readFileSync(file)).samples, (x) => x / 32768);
}
const silence = (ms: number) => new Float32Array(Math.round((ms * RATE) / 1000));
const concat = (parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((k, p) => k + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const gain = (x: Float32Array, db: number) => Float32Array.from(x, (v) => v * 10 ** (db / 20));
const mix = (a: Float32Array, b: Float32Array, at: number) => {
  const out = Float32Array.from(a);
  for (let i = 0; i < b.length && at + i < out.length; i += 1) out[at + i] = Math.max(-1, Math.min(1, out[at + i] + b[i]));
  return out;
};

const sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
const model = (name: string) => path.join(KWS, fs.readdirSync(KWS).find((f) => f.startsWith(name) && f.endsWith('.int8.onnx'))!);
const KEYWORDS = ['▁ST O P ▁ST O P', '▁K EL P I E ▁ST O P', '▁ST O P ▁K EL P I E'].join('\n');

function spotter(threshold: number, score: number) {
  return new sherpa.KeywordSpotter({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: { transducer: { encoder: model('encoder'), decoder: model('decoder'), joiner: model('joiner') }, tokens: path.join(KWS, 'tokens.txt'), numThreads: 1, provider: 'cpu', debug: 0 },
    keywordsBuf: KEYWORDS,
    keywordsBufSize: Buffer.byteLength(KEYWORDS),
    keywordsScore: score,
    keywordsThreshold: threshold,
    maxActivePaths: 4,
  });
}

/** Feed in 100 ms chunks; return the sample index where each keyword fired. */
function run(kws: any, audio: Float32Array): { at: number; keyword: string }[] {
  const st = kws.createStream();
  const hits: { at: number; keyword: string }[] = [];
  const chunk = RATE / 10;
  for (let i = 0; i < audio.length; i += chunk) {
    st.acceptWaveform({ samples: audio.subarray(i, i + chunk), sampleRate: RATE });
    while (kws.isReady(st)) {
      kws.decode(st);
      const r = kws.getResult(st);
      if (r.keyword) {
        hits.push({ at: Math.min(i + chunk, audio.length), keyword: r.keyword });
        kws.reset(st);
      }
    }
  }
  return hits;
}

const monologue = tts(OTHER, 'So the thing about the new office is that the parking situation is honestly terrible, and every morning I end up circling the block three or four times before I find anything, and then I have to walk for ten minutes in the rain.');
const stops = { 'Stop, stop.': tts(USER, 'Stop, stop.'), 'Wayward, stop.': tts(USER, 'Wayward, stop.') };
const chatter = concat(
  [
    tts(OTHER, 'The bus did not stop at our stop this morning, so I walked.'),
    tts(USER, 'Wayward, open Safari and search for flights to Lisbon.'),
    tts(OTHER, 'Did you see the game last night? It went to overtime.'),
    tts(USER, 'Make the window a little bigger, please.'),
    tts(OTHER, 'Stop by the store on your way home if you can.'),
    tts(USER, 'Wayward, what is on my calendar tomorrow?'),
    monologue,
  ].flatMap((x) => [x, silence(700)]),
);

const startAt = Math.round(monologue.length * 0.35);
console.log(`USER=${USER}  OTHER=${OTHER}  model=${path.basename(KWS)}\n`);
console.log('threshold score | detected (of 6: 2 phrases × 0/-10/-20 dB), latency after the stop words | false alarms in 50 s of talk');
for (const threshold of [0.25, 0.15, 0.08]) {
  for (const score of [1, 2]) {
    const kws = spotter(threshold, score);
    let found = 0;
    const lat: number[] = [];
    for (const [, s] of Object.entries(stops)) {
      for (const db of [0, -10, -20]) {
        const scene = concat([silence(500), mix(gain(monologue, db), s, startAt), silence(1500)]);
        const end = RATE / 2 + startAt + s.length;
        const hit = run(kws, scene).find((h) => h.at >= RATE / 2 + startAt);
        if (hit && hit.at - end < 2 * RATE) {
          found += 1;
          lat.push(Math.round(((hit.at - end) / RATE) * 1000));
        }
      }
    }
    const t0 = performance.now();
    const falseHits = run(kws, chatter);
    const ms = performance.now() - t0;
    console.log(`${threshold.toFixed(2)}      ${score}     | ${found}/6  ${lat.length ? `${lat.join(', ')} ms` : ''} | ${falseHits.length} ${falseHits.map((h) => h.keyword).join(', ')}  (${((ms / chatter.length) * RATE).toFixed(1)} ms CPU per s of audio)`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
