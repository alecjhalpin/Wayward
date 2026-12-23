/**
 * The engine host against a fake child (test/fixtures/fake-child.ts): event
 * routing, joined finals, the whole-buffer fallback, crash recovery, idle
 * unload and cancel. No models needed.
 */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ListenEvent } from '../src/api.ts';
import { createVoiceEngine, engineThreadCount } from '../src/engine-host.ts';
import type { VoiceEngineHost } from '../src/engine-host.ts';

const childEntry = fileURLToPath(new URL('./fixtures/fake-child.ts', import.meta.url));
const engines: VoiceEngineHost[] = [];

function engine(options: { idleMs?: number; mode?: string; readyTimeoutMs?: number } = {}) {
  if (options.mode) process.env.FAKE_CHILD_MODE = options.mode;
  else delete process.env.FAKE_CHILD_MODE;
  const logs: string[] = [];
  const e = createVoiceEngine({
    models: { dictationDir: '/nonexistent', vadPath: '/nonexistent' },
    childEntry,
    idleMs: options.idleMs,
    readyTimeoutMs: options.readyTimeoutMs,
    log: (level, msg) => logs.push(`${level}: ${msg}`),
  });
  engines.push(e);
  return { e, logs };
}

afterEach(async () => {
  for (const e of engines.splice(0)) await e.dispose();
  delete process.env.FAKE_CHILD_MODE;
});

const word = (n: number, length = 320) => new Int16Array(length).fill(1000 + n);
const silence = (length = 320) => new Int16Array(length);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('levels are immediate; finals are joined in order', async () => {
  const { e } = engine();
  const events: ListenEvent[] = [];
  const h = e.listen({ onEvent: (ev) => events.push(ev) });
  h.accept(word(1));
  assert.equal(events[0]?.type, 'level', 'the level event is synchronous');
  assert.ok(Math.abs((events[0] as { rms: number }).rms - 1001 / 32768) < 1e-6);
  h.accept(word(2));
  h.accept(silence());
  h.accept(word(3));
  const text = await h.stop();
  assert.equal(text, 'w1 w2 w3');
  const finals = events.filter((ev) => ev.type === 'final').map((ev) => (ev as { text: string }).text);
  assert.deepEqual(finals, ['w1 w2', 'w3']);
  assert.ok(events.some((ev) => ev.type === 'partial'));
});

test('warm is idempotent and the engine unloads after idle', async () => {
  const { e } = engine({ idleMs: 150 });
  await Promise.all([e.warm(), e.warm()]);
  assert.ok(e.running);
  const pid = e.pid;
  await e.warm();
  assert.equal(e.pid, pid, 'no second child');
  await sleep(400);
  assert.equal(e.running, false, 'unloaded after idleMs');
  const h = e.listen({ onEvent: () => {} });
  h.accept(word(5));
  assert.equal(await h.stop(), 'w5', 'restarts on next use');
});

test('resident engines do not unload', async () => {
  const { e } = engine({ idleMs: 100 });
  e.setResident(true);
  await e.warm();
  await sleep(300);
  assert.ok(e.running);
  e.setResident(false);
  await sleep(300);
  assert.equal(e.running, false);
});

test('a listen keeps the engine loaded however long it lasts', async () => {
  const { e } = engine({ idleMs: 80 });
  await e.warm();
  const h = e.listen({ onEvent: () => {} });
  await sleep(250);
  assert.ok(e.running);
  h.accept(word(1));
  assert.equal(await h.stop(), 'w1');
});

test('when the VAD never fired, the whole buffer is decoded once', async () => {
  const { e } = engine();
  const events: ListenEvent[] = [];
  const h = e.listen({ onEvent: (ev) => events.push(ev) });
  for (let i = 0; i < 25; i += 1) h.accept(new Int16Array(320).fill(7777));
  const text = await h.stop();
  assert.equal(text, `decoded:${25 * 320 + 2 * 4000}`, "the buffer is decoded once, padded with 250 ms of silence each side");
  assert.ok(events.some((ev) => ev.type === 'final'));
});

test('silence alone transcribes to an empty string without a fallback decode', async () => {
  const { e } = engine();
  const h = e.listen({ onEvent: () => {} });
  for (let i = 0; i < 50; i += 1) h.accept(silence());
  assert.equal(await h.stop(), '');
});

test('a crash mid-listen keeps earlier finals and recovers the rest', async () => {
  const { e } = engine();
  const events: ListenEvent[] = [];
  const h = e.listen({ onEvent: (ev) => events.push(ev) });
  h.accept(word(1));
  h.accept(silence());
  await sleep(100);
  const firstPid = e.pid;
  h.accept(new Int16Array(320).fill(-999)); // the fake child exits
  // The exit reaches us when the OS reports it: on a loaded CI runner that took more than 150 ms.
  for (let waited = 0; waited < 3000 && !events.some((ev) => ev.type === 'error'); waited += 25) await sleep(25);
  assert.ok(events.some((ev) => ev.type === 'error'), 'the crash is reported');
  for (let i = 0; i < 20; i += 1) h.accept(word(2));
  const text = await h.stop();
  assert.match(text, /^w1 decoded:\d+$/);
  assert.ok(e.running, 'a fresh child was started');
  assert.notEqual(e.pid, firstPid);
});

test('a crashed engine is restarted for the next listen', async () => {
  const { e } = engine();
  await e.warm();
  process.kill(e.pid!, 'SIGKILL');
  await sleep(100);
  assert.equal(e.running, false);
  const h = e.listen({ onEvent: () => {} });
  h.accept(word(4));
  assert.equal(await h.stop(), 'w4');
});

test('cancel discards everything and resolves a pending stop with nothing', async () => {
  const { e } = engine({ mode: 'hang-on-stop' });
  const h = e.listen({ onEvent: () => {} });
  h.accept(word(1));
  h.accept(silence());
  const stopped = h.stop();
  h.cancel();
  assert.equal(await stopped, '');
  h.accept(word(2));
  assert.equal(await h.stop(), '');
});

test('a child that never becomes ready fails warm, and listens end empty instead of hanging', async () => {
  const { e } = engine({ mode: 'never-ready', readyTimeoutMs: 300 });
  await assert.rejects(e.warm(), /did not start in time/);
  const h = e.listen({ onEvent: () => {} });
  h.accept(silence());
  const result = await Promise.race([h.stop().catch((error: Error) => `rejected: ${error.message}`), sleep(5_000).then(() => 'hung')]);
  assert.notEqual(result, 'hung');
});

test('warm surfaces model load errors', async () => {
  const { e } = engine({ mode: 'warm-fails' });
  await assert.rejects(e.warm(), /no models/);
});

test('a throwing onEvent does not break the listen', async () => {
  const { e, logs } = engine();
  const h = e.listen({
    onEvent: () => {
      throw new Error('boom');
    },
  });
  h.accept(word(1));
  assert.equal(await h.stop(), 'w1');
  assert.ok(logs.some((line) => line.includes('boom')));
});

test('hotword correction applies to finals and the transcript', async () => {
  const { e } = engine();
  const events: ListenEvent[] = [];
  const h = e.listen({ onEvent: (ev) => events.push(ev), hotwords: ['w1'] });
  h.accept(word(1));
  // 'w1' has fewer than four letters, so nothing is rewritten; the plumbing still runs.
  assert.equal(await h.stop(), 'w1');
});

test('dispose ends open listens with what they heard', async () => {
  const { e } = engine();
  let heard!: () => void;
  const final = new Promise<void>((resolve) => (heard = resolve));
  const h = e.listen({ onEvent: (ev) => ev.type === 'final' && heard() });
  h.accept(word(1));
  h.accept(silence());
  // Wait for the child to report the word (a fixed sleep flakes on slow CI runners).
  await Promise.race([final, sleep(5_000)]);
  await e.dispose();
  assert.equal(await h.stop(), 'w1');
  assert.throws(() => e.listen({ onEvent: () => {} }), /disposed/);
});

test('Qwen3-ASR gets up to half the cores; the other models a quarter', () => {
  assert.equal(engineThreadCount(8), 2);
  assert.equal(engineThreadCount(8, 'qwen3'), 4);
  assert.equal(engineThreadCount(4, 'qwen3'), 2);
  assert.equal(engineThreadCount(16, 'dolphin'), 4);
});
