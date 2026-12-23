// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Voice match and "stop" with the real speech models, on macOS or Windows.
 *
 * Two system voices stand in for two people: USER (the one Wayward learns)
 * and OTHER (someone nearby). Speech is synthesized to 16 kHz PCM (macOS
 * `say`, Windows System.Speech) and streamed in real time through the voice
 * engine and core's VoiceListener, as the app's mic would feed it.
 *
 *   node eval/voice/isolation.ts [--user Samantha] [--other Daniel] [--data <dir>]
 *
 * 1. Voiceprints: similarity of each voice's sentences to USER's learned
 *    voice (the margin between them is what the thresholds rely on).
 * 2. Conversation: USER gives three commands by name (learning the voice),
 *    OTHER chats and "answers" a question, USER follows up. Only USER's
 *    words, and anyone's use of the name, should become commands.
 * 3. Stop over talk: while a task runs, OTHER talks for ~10 s without a
 *    pause and USER says "stop, stop" into it. A known limit today (the
 *    dictation model hears only the louder talker); reported, not counted.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createVoiceEngine } from '../../packages/voice/src/engine-host.ts';
import { installSpeakerModel, resolveSpeakerModel, resolveVoiceModels } from '../../packages/voice/src/models.ts';
import { parseWav } from '../../packages/voice/src/pcm.ts';
import { VoiceListener, type ListenerDeps } from '../../packages/core/src/voice/listener.ts';
import { cosine, Voiceprint, VOICEPRINT } from '../../packages/core/src/voice/voiceprint.ts';

const WIN = process.platform === 'win32';
const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const USER = arg('user', WIN ? 'Microsoft Zira Desktop' : 'Samantha');
const OTHER = arg('other', WIN ? 'Microsoft David Desktop' : 'Daniel');
const DATA = arg('data', WIN ? path.join(process.env.APPDATA ?? os.homedir(), 'Wayward') : path.join(os.homedir(), 'Library/Application Support/Wayward'));
const RATE = 16000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-isolation-'));
let n = 0;

function tts(voice: string, text: string): Int16Array {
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
  return parseWav(fs.readFileSync(file)).samples;
}
const silence = (ms: number) => new Int16Array(Math.round((ms * RATE) / 1000));
const concat = (parts: Int16Array[]) => {
  const out = new Int16Array(parts.reduce((k, p) => k + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
/** `b` mixed into `a` starting at sample `at` (both at their own level). */
const mix = (a: Int16Array, b: Int16Array, at: number) => {
  const out = Int16Array.from(a);
  for (let i = 0; i < b.length && at + i < out.length; i += 1) out[at + i] = Math.max(-32768, Math.min(32767, out[at + i] + b[i]));
  return out;
};

const resolved = resolveVoiceModels({ dataDir: DATA });
if (resolved.status !== 'ready') {
  console.error(`speech models are not installed in ${DATA}`);
  process.exit(1);
}
const speakerPath = resolveSpeakerModel(DATA) ?? (await installSpeakerModel({ dataDir: DATA }));
console.log(`models: ${resolved.models.dictationDir}\nspeaker: ${speakerPath}\nUSER=${USER}  OTHER=${OTHER}\n`);
const engine = createVoiceEngine({ models: { ...resolved.models, speakerPath }, log: () => undefined });
await engine.warm();

interface Run {
  sent: string[];
  stops: number[];
  logs: string[];
  voices: Float32Array[];
  heard: string[];
}

async function stream(audio: Int16Array, over: Partial<ListenerDeps>, setup?: (l: VoiceListener) => void): Promise<Run> {
  const run: Run = { sent: [], stops: [], logs: [], voices: [], heard: [] };
  let fed = 0;
  const listener = new VoiceListener({
    open: (onEvent) =>
      engine.listen({
        hotwords: ['Wayward'],
        onEvent: (e) => {
          if (e.type === 'final' && e.voice) run.voices.push(e.voice);
          if (e.type === 'final' || (e.type === 'partial' && e.tail)) run.heard.push(`${e.type === 'final' ? 'final' : 'tail'}: ${e.text}`);
          onEvent(e as never);
        },
      }),
    wakeWord: () => 'Wayward',
    selfSpeaking: () => false,
    expectingAnswer: () => false,
    busy: () => false,
    onState: () => undefined,
    onPartial: () => undefined,
    onLevel: () => undefined,
    onWarm: () => undefined,
    onPause: () => undefined,
    onResume: () => undefined,
    onCommand: (text) => run.sent.push(text),
    onStop: () => run.stops.push(fed),
    log: (_l, m) => run.logs.push(m),
    ...over,
  });
  listener.startAmbient();
  setup?.(listener);
  const frame = 320;
  const t0 = performance.now();
  for (let i = 0; i < audio.length; i += frame) {
    listener.accept(audio.subarray(i, i + frame));
    fed = i + frame;
    const due = t0 + (fed / RATE) * 1000;
    await new Promise((r) => setTimeout(r, Math.max(0, due - performance.now())));
  }
  await new Promise((r) => setTimeout(r, 1500));
  listener.dispose();
  return run;
}

// ── 1. Voiceprints ──────────────────────────────────────────────────────────

const LINES = [
  'Wayward, open Safari and search for flights to Lisbon.',
  'Wayward, what is on my calendar tomorrow?',
  'Wayward, email Dana that I am running ten minutes late.',
  'Make the window a little bigger, please.',
  'Did you see the game last night? It went to overtime.',
  'I think the meeting moved to Thursday afternoon.',
];
const printsOf = async (voice: string) => {
  const audio = concat(LINES.flatMap((l) => [tts(voice, l), silence(900)]));
  return (await stream(audio, {})).voices;
};
const userPrints = await printsOf(USER);
const otherPrints = await printsOf(OTHER);
const vp = new Voiceprint();
vp.enroll(userPrints.slice(0, 3), true);
const fmt = (xs: number[]) => xs.map((x) => x.toFixed(2)).join(' ');
const userScores = userPrints.slice(3).map((v) => vp.score(v) ?? NaN);
const otherScores = otherPrints.map((v) => vp.score(v) ?? NaN);
console.log('1. Voiceprints (similarity to USER learned from 3 commands)');
console.log(`   USER, new sentences:  ${fmt(userScores)}   (user >= ${VOICEPRINT.user})`);
console.log(`   OTHER, all sentences: ${fmt(otherScores)}   (other < ${VOICEPRINT.other})`);
console.log(`   USER vs OTHER, pairwise mean: ${(userPrints.flatMap((a) => otherPrints.map((b) => cosine(a, b))).reduce((x, y) => x + y, 0) / (userPrints.length * otherPrints.length)).toFixed(2)}`);
const separated = Math.min(...userScores) > Math.max(...otherScores);
console.log(`   ${separated ? 'PASS' : 'FAIL'}  every USER sentence scores above every OTHER sentence\n`);

// ── 2. Conversation ─────────────────────────────────────────────────────────

const learned = new Voiceprint();
const deps: Partial<ListenerDeps> = {
  voiceOf: (v) => learned.verdict(v),
  enroll: (vs, strong) => learned.enroll(vs, strong),
};
const scene2 = concat([
  silence(500),
  tts(USER, 'Wayward, open Messages.'),
  silence(2000),
  tts(USER, 'Wayward, open the Notes app please.'),
  silence(2000),
  tts(USER, 'Wayward, show me my calendar for tomorrow.'),
  silence(2000),
  tts(OTHER, 'Hey, did you see the game last night? It went to overtime.'),
  silence(2000),
  tts(USER, 'Now open Safari and go to the weather.'),
  silence(2000),
  tts(OTHER, 'I think we should order pizza for dinner tonight.'),
  silence(2000),
]);
const r2 = await stream(scene2, deps);
const want2 = ['Open Messages.', 'Open the Notes app please.', 'Show me my calendar for tomorrow.', 'Now open Safari and go to the weather.'];
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
const ok2 = r2.sent.length === want2.length && want2.every((w, i) => norm(r2.sent[i]) === norm(w));
console.log('2. Conversation: USER learns, OTHER chats in between');
console.log(`   sent: ${JSON.stringify(r2.sent)}`);
console.log(`   dropped as someone else: ${r2.logs.filter((m) => m.includes('someone else')).length}`);
console.log(`   ${ok2 ? 'PASS' : 'FAIL'}  only USER's words became commands\n`);

// Answer: OTHER says yes to a question; USER says yes.
const scene2b = concat([silence(500), tts(OTHER, 'Yes, go ahead and send it.'), silence(2000), tts(USER, 'Yes, go ahead and send it.'), silence(2000)]);
const r2b_sent = (await stream(scene2b, { ...deps, expectingAnswer: () => true })).sent;
const ok2b = r2b_sent.length === 1;
console.log('   Answer to a confirm card');
console.log(`   sent: ${JSON.stringify(r2b_sent)}`);
console.log(`   ${ok2b ? 'PASS' : 'FAIL'}  OTHER's "yes" did not count; USER's did\n`);

// ── 3. Stop over talk ───────────────────────────────────────────────────────

const monologue = concat([
  tts(OTHER, 'So the thing about the new office is that the parking situation is honestly terrible, and every morning I end up circling the block three or four times before I find anything, and then I have to walk for ten minutes in the rain.'),
]);
const stopWords = tts(USER, 'Stop, stop.');
const startAt = Math.round(monologue.length * 0.35);
const gain = (pcm: Int16Array, db: number) => Int16Array.from(pcm, (x) => Math.round(x * 10 ** (db / 20)));
const stopChecks: boolean[] = [];
// The other talker as loud as the user (same distance from the mic), then 10 dB quieter (across a room).
for (const db of [0, -10]) {
  const scene3 = concat([silence(500), mix(gain(monologue, db), stopWords, startAt), silence(2500)]);
  const stopEnd = RATE / 2 + startAt + stopWords.length;
  const monologueEnd = RATE / 2 + monologue.length;
  const r3 = await stream(scene3, { busy: () => true });
  const stopMs = r3.stops.length ? Math.round(((r3.stops[0] - stopEnd) / RATE) * 1000) : null;
  const ok = stopMs !== null && stopMs < 1500;
  stopChecks.push(ok);
  console.log(`3. "Stop, stop" said over 10 s of someone else talking (${db} dB), during a task`);
  console.log(`   stopped ${stopMs === null ? 'never' : `${stopMs} ms after the stop words`}; the talk went on ${Math.round(((monologueEnd - stopEnd) / RATE) * 1000)} ms more (the old wait)`);
  console.log(`   heard: ${JSON.stringify(r3.heard)}`);
  console.log(`   ${ok ? 'PASS' : 'FAIL'}  stopped within 1.5 s, before the talk ended\n`);
}

await engine.dispose();
fs.rmSync(tmp, { recursive: true, force: true });
// Scene 3 is a known limit (docs/PLAN.md, "Voice match and instant stop"): reported, not counted.
const results = [separated, ok2, ok2b];
console.log(`stop over talk (known limit): ${stopChecks.filter(Boolean).length}/${stopChecks.length}`);
console.log(`${results.filter(Boolean).length}/${results.length} checks`);
