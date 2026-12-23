// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';

// These cases are the macOS (TextEdit) practice; pin the platform before the module
// reads it, so they hold on a Windows runner too (windows.test.ts covers Notepad).
(globalThis as { wayward?: { platform: string } }).wayward = { platform: 'darwin' };
const { matchPractice, PRACTICE_TASK, PracticeFlow, practicePhrase } = await import('../src/shared/practice.ts');

test('the practice line is shown with the user’s name, or alone without always-listening', () => {
  assert.equal(practicePhrase('Wayward'), 'Wayward, open TextEdit and type hello from Wayward');
  assert.equal(practicePhrase('Hey Jarvis'), 'Hey Jarvis, open TextEdit and type hello from Wayward');
  assert.equal(practicePhrase(null), 'Open TextEdit and type hello from Wayward');
  assert.equal(practicePhrase('  '), 'Open TextEdit and type hello from Wayward');
});

test('the practice line matches in the ways speech recognition writes it', () => {
  for (const heard of [
    'open TextEdit and type hello from Wayward',
    'Open text edit and type hello from wayword.',
    'Wayward, open TextEdit and type hello from Wayward',
    'open text editor and write hello',
    'Open text it and type hello from Wayward',
    'open TextEdit',
    'launch textedit',
    'open tex dit and type hello from way ward',
    'Öpen TextEdit, type “hello”!',
  ]) {
    assert.equal(matchPractice(heard), 'match', heard);
  }
});

test('anything else is not the practice line', () => {
  for (const heard of ['what’s the weather', 'open Safari', 'email the report to Dana', 'delete my files', 'hello', 'stop', 'text edit']) {
    assert.equal(matchPractice(heard), 'other', heard);
  }
  assert.equal(matchPractice(''), 'empty');
  assert.equal(matchPractice('  …  '), 'empty');
});

test('nothing runs until the line is heard; something else asks again', () => {
  const p = new PracticeFlow();
  assert.equal(p.heard('open TextEdit and type hello'), null, 'not listening before the step begins');
  p.begin();
  assert.ok(p.waiting);
  assert.equal(p.view.phase, 'waiting');

  assert.equal(p.heard('open Safari'), null);
  assert.equal(p.view.retry, 'open Safari');
  assert.equal(p.view.phase, 'waiting');

  assert.equal(p.heard('open text edit and type hello from wayward'), PRACTICE_TASK);
  assert.equal(p.view.phase, 'running');
  assert.equal(p.view.retry, null);
  assert.ok(!p.waiting);
  assert.equal(p.heard('open TextEdit and type hello'), null, 'a second line while running starts nothing');
});

test('a finished run reports its result and listens again', () => {
  const p = new PracticeFlow();
  p.begin();
  assert.equal(p.finished(true), false, 'a task that is not the practice run');
  p.heard('open TextEdit and type hello');
  assert.equal(p.finished(false), true);
  assert.equal(p.view.result, 'failed');
  assert.ok(p.waiting);
  p.heard('open TextEdit and type hello');
  assert.equal(p.finished(true), true);
  assert.equal(p.view.result, 'ok');
});

test('live listening state: partials only while addressed', () => {
  const p = new PracticeFlow();
  p.begin();
  p.listening(false, 'ambient');
  p.partial('open text');
  assert.equal(p.view.partial, '');
  p.listening(true, 'ambient');
  p.partial('open text');
  assert.equal(p.view.partial, 'open text');
  assert.equal(p.view.mic, 'ambient');
  p.listening(false, 'ambient');
  assert.equal(p.view.partial, '');
});

test('leaving the step stops listening; a past success is kept', () => {
  const p = new PracticeFlow();
  p.begin();
  p.heard('open TextEdit and type hello');
  p.finished(true);
  p.end();
  assert.ok(!p.active);
  assert.ok(!p.waiting);
  assert.equal(p.heard('open TextEdit and type hello'), null);
  p.begin();
  assert.equal(p.view.result, 'ok');
  assert.equal(p.view.phase, 'waiting');
});

test('leaving while the task runs: its end is not reported to the step', () => {
  const p = new PracticeFlow();
  p.begin();
  p.heard('open TextEdit and type hello');
  p.end();
  assert.equal(p.finished(true), false);
});
