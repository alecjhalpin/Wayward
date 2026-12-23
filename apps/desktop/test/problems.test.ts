// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// macOS behaviour (Accessibility and Screen Recording exist); Windows has neither.
(globalThis as { wayward?: { platform?: string } }).wayward = { platform: 'darwin' };

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, type CoreStatus } from '@wayward/protocol';

import type { AppState } from '../src/shared/ipc.ts';
import { blockingProblem, firstProblem, problems } from '../src/shared/problems.ts';

function status(patch: Partial<CoreStatus> = {}): CoreStatus {
  return {
    driver: 'connected',
    permissions: { accessibility: true, screenRecording: true, inputMonitoring: true },
    tier: 'standard',
    detectedTier: 'standard',
    profile: 'standard',
    models: [{ role: 'pilot', name: 'Qwen', state: 'warm' }],
    voice: 'ready',
    task: null,
    ...patch,
  } as CoreStatus;
}

function app(patch: Partial<AppState> = {}): AppState {
  return {
    core: { state: 'up', attempt: 0 },
    status: status(),
    settings: { ...DEFAULT_SETTINGS, onboarded: true },
    microphone: 'granted',
    ...patch,
  } as AppState;
}

test('nothing wrong: no problems', () => {
  assert.deepEqual(problems(app()), []);
  assert.equal(firstProblem(app()), null);
});

test('a crashed engine comes first and is fixed by restarting it', () => {
  const p = firstProblem(app({ core: { state: 'failed', attempt: 3 }, microphone: 'denied' }));
  assert.equal(p?.id, 'engine-failed');
  assert.deepEqual(p?.fix, { kind: 'restart-core' });
});

test('Screen Recording off comes before Accessibility and the microphone, and points at Permissions', () => {
  const s = app({ status: status({ permissions: { accessibility: false, screenRecording: false, inputMonitoring: true } }), microphone: 'denied' });
  assert.deepEqual(
    problems(s).map((p) => p.id),
    ['screen-recording', 'accessibility', 'microphone'],
  );
  assert.equal(firstProblem(s)?.title, 'Screen Recording is off');
  assert.deepEqual(firstProblem(s)?.fix, { kind: 'settings', section: 'permissions' });
});

test('setup not finished leads to onboarding', () => {
  const p = firstProblem(app({ settings: { ...DEFAULT_SETTINGS, onboarded: false } }));
  assert.equal(p?.id, 'setup');
  assert.deepEqual(p?.fix, { kind: 'onboarding' });
});

test('downloading models is not a problem; missing ones are', () => {
  assert.equal(firstProblem(app({ status: status({ models: [{ role: 'pilot', name: 'Qwen', state: 'downloading' }] }) })), null);
  assert.equal(firstProblem(app({ status: status({ models: [{ role: 'pilot', name: 'Qwen', state: 'absent' }] }) }))?.id, 'models');
});

test('a task blocked by permissions names the missing one; a microphone problem does not block a task', () => {
  assert.equal(blockingProblem(app({ microphone: 'denied' })), null);
  assert.equal(blockingProblem(app({ status: status({ permissions: { accessibility: false, screenRecording: true, inputMonitoring: true } }) }))?.id, 'accessibility');
  assert.equal(blockingProblem(app({ status: status({ driver: 'not_registered' }) }))?.id, 'driver');
});
