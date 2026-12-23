// Modified for Wayward v0.1.0. See ATTRIBUTION.md. The spoken dog-breed fixture is unchanged.
/**
 * End to end with the real models: macOS `say` speaks a command into a WAV,
 * the PCM streams through createVoiceEngine in 20 ms chunks (real time is not
 * simulated), and the transcript must contain what was said.
 *
 * Needs a dictation model (the 0.6B or 110M installed in the app's data
 * folder, WAYWARD_DATA_DIR or ~/Library/Application Support/Wayward, or
 * Minnow's 110M at ~/.minnow/models/speech/dictation-en) and the bundled VAD;
 * skipped without.
 * Writes its audio to WAYWARD_TEST_TMP, else the OS temp folder.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { ListenEvent } from '../src/api.ts';
import { createVoiceEngine } from '../src/engine-host.ts';
import type { VoiceEngineHost } from '../src/engine-host.ts';
import { resolveVoiceModels } from '../src/models.ts';
import { parseWav } from '../src/pcm.ts';

const resolved = resolveVoiceModels({ dataDir: process.env.WAYWARD_DATA_DIR ?? path.join(os.homedir(), 'Library', 'Application Support', 'Wayward') });
// The test audio is synthesized with macOS `say`, so this suite runs on macOS only.
const skip =
  process.platform !== 'darwin'
    ? 'needs macOS `say` to make the test audio'
    : resolved.status !== 'ready'
      ? `speech models not installed: ${resolved.status === 'missing' ? resolved.message : ''}`
      : false;
const tmp = fs.mkdtempSync(path.join(process.env.WAYWARD_TEST_TMP ?? os.tmpdir(), 'wayward-voice-e2e-'));
let engine: VoiceEngineHost;
const logs: string[] = [];

function sayToPcm(text: string, name: string): Int16Array {
  const file = path.join(tmp, `${name}.wav`);
  execFileSync('/usr/bin/say', ['-o', file, '--data-format=LEI16@16000', '--', text]);
  const wav = parseWav(fs.readFileSync(file));
  assert.equal(wav.sampleRate, 16000);
  assert.equal(wav.channels, 1);
  return wav.samples;
}

/** Leading and trailing silence, as a push-to-talk press has. */
function padded(pcm: Int16Array, leadMs = 300, trailMs = 600): Int16Array {
  const out = new Int16Array(pcm.length + ((leadMs + trailMs) * 16000) / 1000);
  out.set(pcm, (leadMs * 16000) / 1000);
  return out;
}

/** Stream in 20 ms chunks; `realtime` paces them like a microphone would. */
async function transcribe(pcm: Int16Array, hotwords?: string[], realtime = false) {
  const events: ListenEvent[] = [];
  const handle = engine.listen({ onEvent: (e) => events.push(e), hotwords });
  const frame = 320; // 20 ms at 16 kHz
  const t0 = performance.now();
  for (let at = 0; at < pcm.length; at += frame) {
    handle.accept(pcm.subarray(at, at + frame));
    if (realtime) {
      const due = t0 + ((at + frame) / 16000) * 1000;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, due - performance.now())));
    } else if ((at / frame) % 10 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  const started = performance.now();
  const text = await handle.stop();
  const stopMs = performance.now() - started;
  return { text, stopMs, events };
}

before(async () => {
  if (skip || resolved.status !== 'ready') return;
  engine = createVoiceEngine({ models: resolved.models, log: (level, msg) => logs.push(`${level}: ${msg}`) });
  const started = performance.now();
  await engine.warm();
  console.log(`# ${resolved.model} from ${resolved.source}: ${resolved.models.dictationDir}`);
  console.log(`# warm (spawn + load Parakeet and VAD): ${Math.round(performance.now() - started)} ms`);
});

after(async () => {
  await engine?.dispose();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a spoken command transcribes with the real models', { skip }, async () => {
  const pcm = padded(sayToPcm('open safari and search for kelpie dogs', 'command'));
  const { text, stopMs, events } = await transcribe(pcm, ['Kelpie'], true);
  const partials = events.filter((e) => e.type === 'partial').map((e) => (e as { text: string }).text);
  console.log(`# partials (real-time pacing): ${JSON.stringify(partials)}`);
  console.log(`# transcript: ${JSON.stringify(text)}; stop() -> transcript ${stopMs.toFixed(1)} ms`);
  console.log(`# events: ${events.filter((e) => e.type === 'partial').length} partials, ${events.filter((e) => e.type === 'final').length} finals, ${events.filter((e) => e.type === 'level').length} levels`);
  assert.match(text, /safari/i);
  assert.match(text, /kelpie/i);
  assert.ok(events.some((e) => e.type === 'level'));
  assert.ok(partials.length > 0, 'partials arrive while talking');
  assert.ok(!events.some((e) => e.type === 'error'), JSON.stringify(events.filter((e) => e.type === 'error')));
});

test('without hotwords the plain transcript still has the command', { skip }, async () => {
  // Real-time, released 100 ms after the last word: the VAD has not closed the
  // utterance yet, so stop() pays for the flush and the final decode.
  const pcm = padded(sayToPcm('open safari and search for kelpie dogs', 'command-plain'), 300, 100);
  const { text, stopMs } = await transcribe(pcm, undefined, true);
  console.log(`# no hotwords, released right after speaking: ${JSON.stringify(text)}; stop() -> transcript ${stopMs.toFixed(1)} ms`);
  assert.match(text, /safari/i);
  assert.match(text, /search/i);
});

test('two sentences with a pause come back as one joined transcript', { skip }, async () => {
  const a = sayToPcm('open the downloads folder', 'two-a');
  const b = sayToPcm('then sort by date', 'two-b');
  const gap = new Int16Array(16000); // 1 s pause: the VAD closes the first utterance
  const pcm = new Int16Array(a.length + gap.length + b.length);
  pcm.set(a, 0);
  pcm.set(b, a.length + gap.length);
  const { text, stopMs, events } = await transcribe(padded(pcm));
  console.log(`# two utterances: ${JSON.stringify(text)}; stop() -> transcript ${stopMs.toFixed(1)} ms`);
  assert.ok(events.filter((e) => e.type === 'final').length >= 2, 'one final per utterance');
  assert.match(text, /downloads/i);
  assert.match(text, /sort by date/i);
});

test('a quick command with no padding still transcribes', { skip }, async () => {
  const pcm = sayToPcm('stop', 'quick');
  const { text, stopMs } = await transcribe(pcm);
  console.log(`# quick: ${JSON.stringify(text)}; stop() -> transcript ${stopMs.toFixed(1)} ms`);
  assert.match(text, /stop/i);
});

test('a killed engine recovers on the next listen', { skip }, async () => {
  const pid = engine.pid;
  assert.ok(pid);
  process.kill(pid, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const pcm = padded(sayToPcm('open safari', 'after-crash'));
  const { text, stopMs } = await transcribe(pcm);
  console.log(`# after crash (cold restart): ${JSON.stringify(text)}; stop() -> transcript ${stopMs.toFixed(1)} ms`);
  assert.match(text, /safari/i);
});
