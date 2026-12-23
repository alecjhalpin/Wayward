import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idleCloses, stopEffect } from '../src/shared/hud-task.ts';

test('a pill for words that started no task closes when core says nothing is running', () => {
  for (const mode of ['listening', 'transcribing', 'thinking'] as const) {
    assert.equal(idleCloses(mode, null, false), true, mode);
    assert.equal(idleCloses(mode, '', false), true, mode);
  }
});

test('idle never closes a real task, one just sent to core, or a result', () => {
  assert.equal(idleCloses('thinking', 't1', false), false);
  assert.equal(idleCloses('thinking', null, true), false);
  assert.equal(idleCloses('done', null, false), false);
  assert.equal(idleCloses('entry', null, false), false);
});

test('Stop always does something while a pill is up', () => {
  assert.equal(stopEffect('acting', 't1'), 'task');
  assert.equal(stopEffect('thinking', null), 'close');
  assert.equal(stopEffect('thinking', ''), 'close');
  assert.equal(stopEffect('done', null), 'close');
  assert.equal(stopEffect('hidden', null), 'none');
});
