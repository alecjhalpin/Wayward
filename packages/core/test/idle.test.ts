// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

process.env.WAYWARD_PLATFORM = 'win32';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-idle-'));
// Keep these tests out of the user's real log folder.
process.env.LOCALAPPDATA = tmp;
const { Wayward } = await import('../src/wayward.ts');
const { ModelManager, warmUpText } = await import('../src/models/manager.ts');
const { loadProfile } = await import('../src/models/profiles.ts');

type Event = { type: string; taskId?: string; phase?: string; ok?: boolean; state?: string };

function wayward() {
  const events: Event[] = [];
  const k = new Wayward({ dataDir: fs.mkdtempSync(path.join(tmp, 'data-')), resourcesDir: null, bridgePath: null, appVersion: 'test', voice: false, emit: (e) => events.push(e as Event) });
  const say = (text: string) => (k as unknown as { onSpokenCommand(t: string, i: object): void }).onSpokenCommand(text, { via: 'conversation', addressedAt: 0 });
  return { k, events, say };
}

test('words that start no task are followed by idle, so the app does not show "thinking" forever', () => {
  for (const text of ['Stop.', 'Okay.', 'Pause.']) {
    const { events, say } = wayward();
    say(text);
    const final = events.findIndex((e) => e.type === 'voice.final');
    const idle = events.findIndex((e) => e.type === 'task.phase' && e.phase === 'idle' && e.taskId === '');
    assert.ok(final >= 0 && idle > final, text);
  }
});

test('a "stop" heard live with nothing running also ends in idle', () => {
  const { k, events } = wayward();
  (k as unknown as { onSpokenStop(): void }).onSpokenStop();
  assert.equal(events.at(-1)?.phase, 'idle');
});

test('a task that cannot start is reported, not only logged', async () => {
  const { events, say } = wayward(); // no driver connected
  say('Write an email to Dana');
  await new Promise((r) => setImmediate(r));
  assert.equal(events.at(-1)?.type, 'task.done');
  assert.equal(events.at(-1)?.ok, false);
});

test('a PC runs a screen-sized prompt after restoring the prefix; a Mac does not', async () => {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const [platform, calls] of [['win32', 1], ['darwin', 0]] as const) {
      process.env.WAYWARD_PLATFORM = platform;
      bodies.length = 0;
      const states: string[] = [];
      const m = new ModelManager({ dataDir: fs.mkdtempSync(path.join(tmp, 'm-')), resourcesDir: null, profile: loadProfile('pro'), settings: () => ({}) as never, emit: () => states.push(m.status()[0].state), log: () => {} });
      (m as unknown as { server: object }).server = { running: true, endpoint: { url, apiKey: 'k', model: 'pilot', llamaExtensions: true }, restoreSlot: async () => true, stop() {} };
      await m.prewarm('system prompt');
      assert.equal(bodies.length, calls, platform);
      if (calls) {
        assert.ok(bodies[0].includes('system prompt') && bodies[0].includes('#220'));
        assert.deepEqual(states, ['loading', 'warm']);
      }
      m.shutdown();
    }
  } finally {
    process.env.WAYWARD_PLATFORM = 'win32';
    server.close();
  }
  assert.ok(warmUpText().length > 4000 && warmUpText().length < 10_000);
});

test('with a screen reader on, only the talk hotkey answers a confirm card, and nothing counts down', async () => {
  const { k, events } = wayward();
  await k.handle({ type: 'a11y.screenReader', on: true });
  type Priv = { askConfirm(r: object, s: AbortSignal): Promise<boolean>; onSpokenCommand(t: string, i: object): void };
  const p = k as unknown as Priv;
  const req = { confirmId: 'c1', taskId: 't1', risk: 'notable', title: 'Delete 3 files', facts: [], request: 'tidy up', verb: 'delete', countdownSec: 3 };
  let settled: boolean | null = null;
  const answer = p.askConfirm(req, new AbortController().signal).then((v) => (settled = v));
  const shown = events.find((e) => e.type === 'confirm.request') as unknown as { confirm: { countdownSec: number | null } };
  assert.equal(shown.confirm.countdownSec, null);
  // VoiceOver reading the card aloud: the bare verb, the decline button, the title with the name.
  const later = performance.now() + 1;
  for (const [text, via] of [['Delete', 'answer'], ['Don’t Delete, and end the task', 'conversation'], ['needs your OK: Delete 3 files', 'wake']]) {
    p.onSpokenCommand(text, { via, addressedAt: later });
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, null);
  p.onSpokenCommand('delete it', { via: 'hotkey', addressedAt: later });
  assert.equal(await answer, true);
});

test('without a screen reader a spoken reply still answers the card', async () => {
  const { k } = wayward();
  type Priv = { askConfirm(r: object, s: AbortSignal): Promise<boolean>; onSpokenCommand(t: string, i: object): void };
  const p = k as unknown as Priv;
  const answer = p.askConfirm({ confirmId: 'c2', taskId: 't2', risk: 'irreversible', title: 'Delete 3 files', facts: [], request: 'tidy up', verb: 'delete', countdownSec: null }, new AbortController().signal);
  p.onSpokenCommand('no', { via: 'answer', addressedAt: performance.now() + 1 });
  assert.equal(await answer, false);
});

test('a line for a screen reader user is spoken only while one is on', async () => {
  const { k } = wayward();
  const said: string[] = [];
  (k as unknown as { say(t: string): void }).say = (t) => said.push(t);
  await k.handle({ type: 'a11y.announce', text: 'Done: sent', speak: true });
  assert.deepEqual(said, []);
  await k.handle({ type: 'a11y.screenReader', on: true });
  await k.handle({ type: 'a11y.announce', text: 'Done: sent', speak: true });
  assert.deepEqual(said, ['Done: sent']);
});
