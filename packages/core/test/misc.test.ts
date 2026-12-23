// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// These tests check the macOS behaviour; they run the same on any OS (see windows.test.ts for Windows).
process.env.WAYWARD_PLATFORM ??= 'darwin';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AXNode, Snapshot } from '@wayward/protocol';
import { spokenAnswer, voiceApproval } from '../src/wayward.ts';
import { compactObservation, diffObservation, estimateTokens } from '../src/observe/observe.ts';
import { MemoryStore, SettingsStore } from '../src/store.ts';
import { detectTier } from '../src/models/profiles.ts';

test('voice approval needs the verb for irreversible actions', () => {
  assert.equal(voiceApproval('send it', { verb: 'send', risk: 'irreversible' }), true);
  assert.equal(voiceApproval('yes', { verb: 'send', risk: 'irreversible' }), null);
  assert.equal(voiceApproval('yes go ahead', { verb: 'move to trash', risk: 'notable' }), true);
  assert.equal(voiceApproval('delete them', { verb: 'delete', risk: 'irreversible' }), true);
  assert.equal(voiceApproval("no don't send it", { verb: 'send', risk: 'irreversible' }), false);
  assert.equal(voiceApproval('cancel', { verb: 'send', risk: 'irreversible' }), false);
});

test('tiers follow PLAN §3.2', () => {
  const t = (gb: number) => detectTier({ memBytes: gb * 2 ** 30, chip: 'x' }).tier;
  assert.equal(t(8), null);
  assert.equal(t(16), 'compact');
  assert.equal(t(24), 'compact');
  assert.equal(t(36), 'standard');
  assert.equal(t(48), 'standard');
  assert.equal(t(64), 'pro');
  assert.equal(t(128), 'max');
});

function bigSnapshot(n: number): Snapshot {
  const nodes: AXNode[] = Array.from({ length: n }, (_, i) => ({
    id: i + 1, parent: i ? 1 : null, depth: i ? 2 : 1, role: i % 3 ? 'AXButton' : 'AXStaticText', label: `Element number ${i} with a fairly long label`,
    enabled: true, focused: i === 250, actions: i % 3 ? ['Press'] : [], frame: [0, i * 10, 100, 10], fp: String(i),
  }));
  return { snapshotId: 1, app: { pid: 1, bundleId: 'x.y.z', name: 'X', active: true, hidden: false }, window: { title: 'W', frame: [0, 0, 1000, 1000] }, focusedId: 251, nodes, truncated: false, elapsedMs: 1 };
}

test('observations respect the token budget and keep the focused element', () => {
  const snap = bigSnapshot(600);
  const obs = compactObservation(snap, { maxTokens: 800 });
  assert.ok(obs.tokens <= 820, `tokens ${obs.tokens}`);
  assert.match(obs.text, /#251 .*focused/);
  assert.match(obs.text, /more elements hidden; use find/);
});

test('diffs are small and append-only', () => {
  const a = bigSnapshot(40);
  const b = structuredClone(a);
  b.snapshotId = 2;
  b.nodes[5].label = 'Renamed';
  b.nodes.push({ ...b.nodes[6], id: 999, label: 'New thing' });
  const d = diffObservation(a, b, { maxTokens: 800 });
  assert.equal(d.full, false);
  assert.match(d.text, /~ #6 button "Renamed"/);
  assert.match(d.text, /\+ #999 text "New thing"/);
  assert.ok(estimateTokens(d.text) < 40);
  const other = structuredClone(b);
  other.app = { ...other.app, pid: 2 };
  assert.equal(diffObservation(b, other, { maxTokens: 800 }).full, true);
});

test('settings sanitize unsafe values; memory snippets stay small', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-'));
  const s = new SettingsStore(dir);
  const v = s.set({ allowedUrlSchemes: ['slack', 'javascript', 'file', 'zoommtg:'], autonomy: 'yolo' as never });
  assert.deepEqual(v.allowedUrlSchemes, ['slack', 'zoommtg']);
  assert.equal(v.autonomy, 'auto');
  assert.equal(new SettingsStore(dir).get().allowedUrlSchemes.length, 2);
  const m = new MemoryStore(dir);
  for (let i = 0; i < 100; i++) m.add(`Fact ${i}: my colleague number ${i} is called Person${i}`);
  m.add('My manager is Dana Ruiz (dana@example.com)');
  const snip = m.snippet('email my manager dana')!;
  assert.match(snip.split('\n')[0], /Dana Ruiz/);
  assert.ok(snip.length <= 1000);
  fs.rmSync(dir, { recursive: true });
});

test('spoken approval only counts when listening started after the card', () => {
  const req = { verb: 'send', risk: 'irreversible' as const };
  assert.equal(spokenAnswer('send it', req, 2000, 1000), true);
  assert.equal(spokenAnswer('send it', req, 500, 1000), null);
  assert.equal(spokenAnswer('cancel', req, 500, 1000), null);
  assert.equal(spokenAnswer('cancel', req, 2000, 1000), false);
  // Hands-free: no name needed, but a stray "yeah" never approves what can't be undone.
  assert.equal(spokenAnswer('yeah', req, 2000, 1000), null);
  assert.equal(spokenAnswer('yes, send it', req, 2000, 1000), true);
  assert.equal(spokenAnswer('yeah', { verb: 'save', risk: 'notable' }, 2000, 1000), true);
  // Wayward asked out loud: a plain yes answers even an irreversible card; a yes inside chatter does not.
  assert.equal(spokenAnswer('Yes.', req, 2000, 1000, true), true);
  assert.equal(spokenAnswer('yeah go ahead', req, 2000, 1000, true), true);
  assert.equal(spokenAnswer('yes I think the weather is nice', req, 2000, 1000, true), null);
  assert.equal(spokenAnswer('Yes.', req, 500, 1000, true), null, 'said before the card');
  assert.equal(spokenAnswer('no', req, 2000, 1000, true), false);
});
