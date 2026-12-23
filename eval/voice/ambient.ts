// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Always-listening end to end with the real speech models: macOS `say`
 * speaks a scene (chatter, then "Wayward, …", pauses, more chatter) into
 * 16 kHz PCM, which streams in real time through the voice engine and core's
 * VoiceListener exactly as the app's mic would feed it. Reports which
 * commands were sent, how long after the last word each was sent, and how
 * early the wake word was heard.
 *
 *   node eval/voice/ambient.ts [--wake Wayward] [--voice Samantha] [--fast]
 *
 * --fast streams faster than real time (timers then run compressed, so
 * latencies are not meaningful).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createVoiceEngine } from '../../packages/voice/src/engine-host.ts';
import { resolveVoiceModels } from '../../packages/voice/src/models.ts';
import { parseWav } from '../../packages/voice/src/pcm.ts';
import { VoiceListener } from '../../packages/core/src/voice/listener.ts';
import { controlWord } from '../../packages/core/src/voice/wake.ts';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const WAKE = arg('wake', 'Wayward');
const VOICE = arg('voice', 'Samantha');
const REALTIME = !process.argv.includes('--fast');
const RATE = 16000;

type Piece = { say: string; expect?: string } | { silence: number };

/** Each scene: what is said, with the command we expect Wayward to send (if any). */
const SCENES: { name: string; pieces: Piece[] }[] = [
  { name: 'plain command', pieces: [{ silence: 800 }, { say: `${WAKE}, open Safari and search for flights to Lisbon.`, expect: 'open safari and search for flights to lisbon' }, { silence: 2500 }] },
  { name: 'chatter is ignored', pieces: [{ silence: 500 }, { say: 'So I told him the meeting moved to Thursday afternoon.' }, { silence: 1200 }, { say: 'Yeah, that works for me.' }, { silence: 2000 }] },
  { name: 'hey + name, pause, command', pieces: [{ silence: 500 }, { say: `Hey ${WAKE}.` }, { silence: 1500 }, { say: 'What is on my calendar tomorrow?', expect: 'what is on my calendar tomorrow' }, { silence: 2500 }] },
  { name: 'mid-command pause joins', pieces: [{ silence: 500 }, { say: `${WAKE}, email Dana` }, { silence: 400 }, { say: "that I'm running ten minutes late.", expect: "email dana that i'm running 10 minutes late" }, { silence: 2500 }] },
  { name: 'mention mid-sentence is ignored', pieces: [{ silence: 500 }, { say: `I asked ${WAKE} to do it yesterday, and it worked.` }, { silence: 2000 }] },
  {
    name: 'conversation: follow-up, then stop listening',
    pieces: [
      { silence: 500 },
      { say: `${WAKE}, open Messages.`, expect: 'open messages' },
      { silence: 2000 },
      { say: 'Text Sammy that I am on my way.', expect: 'text sammy that i am on my way' },
      { silence: 2000 },
      { say: 'Stop listening.' },
      { silence: 1500 },
      { say: 'Anyway, what time is dinner?' },
      { silence: 2000 },
    ],
  },
  { name: 'stop is immediate', pieces: [{ silence: 500 }, { say: `${WAKE}, stop.`, expect: 'stop' }, { silence: 1500 }] },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-ambient-'));

function say(text: string, i: number): Int16Array {
  const file = path.join(tmp, `${i}.wav`);
  execFileSync('/usr/bin/say', ['-v', VOICE, '-o', file, '--data-format=LEI16@16000', '--', text]);
  return parseWav(fs.readFileSync(file)).samples;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, '').replace(/\s+/g, ' ').trim();

const resolved = resolveVoiceModels({ dataDir: path.join(os.homedir(), 'Library/Application Support/Wayward') });
if (resolved.status !== 'ready') {
  console.error('speech models are not installed');
  process.exit(1);
}
console.log(`models: ${resolved.models.dictationDir}`);
const engine = createVoiceEngine({ models: resolved.models, log: () => undefined });
await engine.warm();

let pass = 0;
let total = 0;
const sendLatencies: number[] = [];
for (const scene of SCENES) {
  // Build the scene audio and remember when each spoken piece ends.
  const chunks: Int16Array[] = [];
  const ends: number[] = [];
  let samples = 0;
  for (const [i, p] of scene.pieces.entries()) {
    const pcm = 'say' in p ? say(p.say, i) : new Int16Array((p.silence * RATE) / 1000);
    chunks.push(pcm);
    samples += pcm.length;
    if ('say' in p) ends.push(samples);
  }
  const expected = scene.pieces.filter((p): p is { say: string; expect: string } => 'say' in p && !!p.expect).map((p) => p.expect);
  const audio = new Int16Array(samples);
  let at = 0;
  for (const c of chunks) {
    audio.set(c, at);
    at += c.length;
  }

  const sent: { text: string; atSample: number }[] = [];
  let wakeAt: number | null = null;
  let fed = 0;
  const listener = new VoiceListener({
    open: (onEvent) => engine.listen({ onEvent: onEvent as never, hotwords: [WAKE] }),
    wakeWord: () => WAKE,
    selfSpeaking: () => false,
    expectingAnswer: () => false,
    busy: () => false,
    onState: (s) => {
      if (s === 'addressed' && wakeAt === null) wakeAt = fed;
    },
    onPartial: () => undefined,
    onLevel: () => undefined,
    onWarm: () => undefined,
    onPause: () => undefined,
    onResume: () => undefined,
    onCommand: (text) => sent.push({ text, atSample: fed }),
    log: () => undefined,
  });
  listener.startAmbient();
  const frame = 320;
  const t0 = performance.now();
  for (let i = 0; i < audio.length; i += frame) {
    listener.accept(audio.subarray(i, i + frame));
    fed = i + frame;
    const due = t0 + (fed / RATE) * 1000 * (REALTIME ? 1 : 0.25);
    await new Promise((r) => setTimeout(r, Math.max(0, due - performance.now())));
  }
  listener.dispose();

  const got = sent.map((s) => norm(s.text));
  const ok = got.length === expected.length && expected.every((e, i) => got[i] === norm(e) || (controlWord(e) !== null && controlWord(sent[i].text) === controlWord(e)));
  total += 1;
  if (ok) pass += 1;
  const lastSpeechEnd = ends.at(-1) ?? 0;
  const latency = sent.length ? Math.round(((sent.at(-1)!.atSample - lastSpeechEnd) / RATE) * 1000) : null;
  if (latency !== null && expected.length) sendLatencies.push(latency);
  const firstSpeech = scene.pieces.findIndex((p) => 'say' in p);
  void firstSpeech;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${scene.name}`);
  console.log(`      sent: ${JSON.stringify(sent.map((s) => s.text))}${expected.length ? `  expected: ${JSON.stringify(expected)}` : ''}`);
  if (latency !== null && REALTIME) console.log(`      sent ${latency} ms after the last word`);
  if (wakeAt !== null && REALTIME) console.log(`      addressed at ${((wakeAt / RATE) * 1000).toFixed(0)} ms into the scene`);
}
await engine.dispose();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass}/${total} scenes${REALTIME && sendLatencies.length ? ` · median send ${sendLatencies.sort((a, b) => a - b)[Math.floor(sendLatencies.length / 2)]} ms after the last word` : ''}`);
