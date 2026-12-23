// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { formatCombo, modifierGlyphs, speakCombo, toAccelerator, validateCombo } from '../src/shared/hotkeys.ts';
import { isWindows, thisComputer } from '../src/shared/platform.ts';
import { matchPractice } from '../src/shared/practice.ts';
import { parseCsvLine, parseTasklist } from '../src/main/tasklist.ts';

// The shared modules read the platform from window.wayward (renderers) before
// process.platform (main), so a fake bridge switches them to Windows here.
const g = globalThis as unknown as { wayward?: { platform: string } };
function asWindows(): void {
  g.wayward = { platform: 'win32' };
}
afterEach(() => {
  delete g.wayward;
});

test('macOS wording is unchanged off Windows', () => {
  assert.equal(isWindows(), process.platform === 'win32');
  if (process.platform === 'win32') return;
  assert.equal(thisComputer(), 'this Mac');
  assert.equal(formatCombo('ctrl+alt+space'), '⌃⌥Space');
  assert.equal(formatCombo('ctrl+alt+escape'), '⌃⌥⎋');
  assert.equal(toAccelerator('cmd+shift+k'), 'Shift+Command+K');
  assert.equal(validateCombo('alt+k'), 'macOS doesn’t allow Option- or Shift-only global shortcuts. Add ⌃ or ⌘.');
});

test('on Windows, shortcuts read as words and cmd is the Windows key', () => {
  asWindows();
  assert.equal(thisComputer(), 'this PC');
  assert.equal(formatCombo('ctrl+alt+space'), 'Ctrl+Alt+Space');
  assert.equal(formatCombo('ctrl+alt+escape'), 'Ctrl+Alt+Esc');
  assert.equal(formatCombo('ctrl+alt+return'), 'Ctrl+Alt+Enter');
  assert.equal(formatCombo('ctrl+alt+k'), 'Ctrl+Alt+K');
  assert.equal(formatCombo('cmd+shift+k'), 'Win+Shift+K');
  assert.equal(speakCombo('ctrl+alt+space'), 'Control Alt Space');
  assert.equal(toAccelerator('ctrl+alt+space'), 'Control+Alt+Space');
  assert.equal(toAccelerator('cmd+k'), 'Super+K');
  assert.equal(modifierGlyphs({ ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }), 'Ctrl+Alt+');
});

test('on Windows, validation wants Ctrl or Win and knows Windows’ reserved combos', () => {
  asWindows();
  assert.equal(validateCombo('ctrl+alt+space'), null);
  assert.equal(validateCombo('ctrl+alt+k'), null);
  assert.match(validateCombo('alt+k') ?? '', /Ctrl/);
  assert.match(validateCombo('shift+k') ?? '', /Ctrl/);
  assert.match(validateCombo('ctrl+shift+escape') ?? '', /Task Manager/);
  assert.match(validateCombo('ctrl+c') ?? '', /Copy/);
  assert.match(validateCombo('cmd+l') ?? '', /lock/);
});

test('on Windows, the practice line is about Notepad', () => {
  asWindows();
  for (const heard of ['open Notepad and type hello from Wayward', 'Wayward, open note pad and type hello', 'launch notepad', 'open no pad and write hello']) {
    assert.equal(matchPractice(heard), 'match', heard);
  }
  for (const heard of ['open TextEdit', 'what’s the weather', 'notepad']) {
    assert.equal(matchPractice(heard), 'other', heard);
  }
});

test('tasklist CSV lines parse with quotes and commas', () => {
  assert.deepEqual(parseCsvLine('"a","b, c","d ""e"""'), ['a', 'b, c', 'd "e"']);
});

test('tasklist /v: apps with a window, once each, localized "no window" title, no Wayward or shell plumbing', () => {
  const csv = [
    '"System Idle Process","0","Services","0","8 K","Unknown","NT AUTHORITY\\SYSTEM","12:00:00","Nicht zutreffend"',
    '"System","4","Services","0","144 K","Unknown","N/A","0:10:00","Nicht zutreffend"',
    '"svchost.exe","1200","Services","0","10,000 K","Unknown","NT AUTHORITY\\SYSTEM","0:00:01","Nicht zutreffend"',
    '"Notepad.exe","4242","Console","1","30,000 K","Running","PC\\me","0:00:02","Untitled - Notepad"',
    '"notepad.exe","4243","Console","1","30,000 K","Running","PC\\me","0:00:02","notes.txt - Notepad"',
    '"Wayward.exe","5000","Console","1","90,000 K","Running","PC\\me","0:00:09","Wayward"',
    '"TextInputHost.exe","5100","Console","1","9,000 K","Running","PC\\me","0:00:00","Windows Input Experience"',
    '"msedge.exe","6000","Console","1","200,000 K","Running","PC\\me","0:01:00","New tab - Microsoft Edge"',
    '"msedge.exe","6001","Console","1","50,000 K","Running","PC\\me","0:00:01","Nicht zutreffend"',
    '',
  ].join('\r\n');
  assert.deepEqual(parseTasklist(csv), [
    { image: 'notepad.exe', name: 'Notepad' },
    { image: 'msedge.exe', name: 'Msedge' },
  ]);
});
