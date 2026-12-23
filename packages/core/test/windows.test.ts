// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// The Windows path of core, exercised on any OS through WAYWARD_PLATFORM.
// Node runs each test file in its own process, so setting it here touches nothing else.
process.env.WAYWARD_PLATFORM = 'win32';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AXNode, Snapshot, AppInfo } from '@wayward/protocol';
import { classify, classifyAndDecide, type SafetyContext } from '../src/safety/classify.ts';
import { actionGrammar, normalizeCombo, parseAction } from '../src/dsl/actions.ts';
import { systemPrompt } from '../src/agent/prompt.ts';
import { AppSet, appKeys, onDenyList, windowsCombo } from '../src/platform.ts';
import { FLOOR_APPS, SENSITIVE_APPS, TERMINAL_APPS } from '../src/safety/lists.ts';
import { DriverError, MOCK_SCRIPTS, MockDriver } from '@wayward/driver-client';
import { DEFAULT_SETTINGS } from '@wayward/protocol';
import { TaskSession, type Pilot } from '../src/agent/session.ts';
import { matchFastPath } from '../src/agent/fastpath.ts';
import { resolveApp } from '../src/agent/apps.ts';
import { adjustForMachine, detectTier, loadProfile, qwen4ForPC } from '../src/models/profiles.ts';
import { shardFiles } from '../src/models/locate.ts';
import { LlamaServer } from '../src/models/llama.ts';
import { ModelManager } from '../src/models/manager.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const app = (bundleId: string, name: string): AppInfo => ({ pid: 10, bundleId, name, active: true, hidden: false });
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
    denyApps: [], allowedUrlSchemes: [], scripts: MOCK_SCRIPTS, sensitiveSources: new Set(), protectedPaths: ['AppData\\Roaming\\Wayward'],
    ...over,
  };
}
const risk = (line: string, c: SafetyContext) => classify(parseAction(line), c).risk;

const OUTLOOK = app('C:\\Program Files\\Microsoft Office\\root\\Office16\\OUTLOOK.EXE', 'Outlook');
const EXPLORER = app('C:\\Windows\\explorer.exe', 'Windows Explorer');
const NOTEPAD = app('C:\\Windows\\System32\\notepad.exe', 'Notepad');
const TERMINAL = app('Microsoft.WindowsTerminal_8wekyb3d8bbwe!App', 'Terminal');
const SETTINGS = app('windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel', 'Settings');

test('combos translate the way the Windows driver presses them', () => {
  const cases: [string, string][] = [
    ['cmd+s', 'ctrl+s'],
    ['cmd+shift+n', 'ctrl+shift+n'],
    ['cmd+q', 'alt+f4'],
    ['cmd+tab', 'alt+tab'],
    ['cmd+space', 'win+s'],
    ['cmd+shift+left', 'shift+home'],
    ['cmd+down', 'ctrl+end'],
    ['cmd+m', 'win+down'],
    ['cmd+shift+z', 'ctrl+y'],
    ['alt+left', 'ctrl+left'],
    ['alt+delete', 'ctrl+delete'],
    ['ctrl+c', 'ctrl+c'],
    ['win+r', 'win+r'],
    ['return', 'return'],
  ];
  for (const [mac, win] of cases) assert.equal(windowsCombo(mac), win, mac);
  assert.equal(normalizeCombo('Cmd+Return'), 'ctrl+return');
  assert.equal(normalizeCombo('win+L'), 'win+l');
  assert.equal(normalizeCombo('option+left'), 'ctrl+left');
  assert.throws(() => normalizeCombo('win+l', 'x', 'darwin'));
  assert.equal(normalizeCombo('cmd+q', 'x', 'darwin'), 'cmd+q');
});

test('app ids map to table keys', () => {
  assert.deepEqual(appKeys('Microsoft.WindowsTerminal_8wekyb3d8bbwe!App'), ['Microsoft.WindowsTerminal_8wekyb3d8bbwe!App', 'pkg:microsoft.windowsterminal']);
  assert.deepEqual(appKeys('C:\\Program Files\\Slack\\slack.exe'), ['C:\\Program Files\\Slack\\slack.exe', 'exe:slack.exe']);
  assert.deepEqual(appKeys('com.apple.mail'), ['com.apple.mail']);
  const set = new AppSet(['com.apple.mail'], ['exe:outlook.exe']);
  assert.ok(set.has('com.apple.mail'));
  assert.ok(set.has('C:\\X\\OUTLOOK.EXE'));
  assert.ok(!set.has('com.apple.Notes'));
  assert.ok(FLOOR_APPS.has('C:\\Program Files\\1Password\\app\\8\\1Password.exe'));
  assert.ok(FLOOR_APPS.has('C:\\Windows\\regedit.exe'));
  assert.ok(FLOOR_APPS.has('com.1password.1password'), 'macOS entries still match');
  assert.ok(TERMINAL_APPS.has(TERMINAL.bundleId));
  assert.ok(SENSITIVE_APPS.has(OUTLOOK.bundleId));
});

test('the Windows prompt and grammar', () => {
  const p = systemPrompt({ vision: false, scripts: [] });
  assert.match(p, /You operate this Windows PC/);
  assert.match(p, /ctrl alt shift win;/);
  assert.match(p, /key ctrl\+l, type the address/);
  assert.doesNotMatch(p, /shortcut "Name"/);
  assert.doesNotMatch(p, /Mac/);
  const g = actionGrammar({ vision: true });
  assert.match(g, /mod ::= "cmd" \| "shift" \| "alt" \| "ctrl" \| "win"/);
  assert.doesNotMatch(g, /shortcut/);
  // The macOS text is unchanged when asked for explicitly.
  assert.match(systemPrompt({ vision: false, scripts: [], os: 'darwin' }), /You operate this Mac[\s\S]*shortcut "Name"/);
  assert.match(actionGrammar({ vision: false, os: 'darwin' }), /"fn"[\s\S]*shortcut ::=/);
});

test('Outlook: ctrl+return and alt+s send, Return presses the default', () => {
  const nodes = [node(1, 'AXTextField', 'To', { value: 'dana@example.com' }), node(2, 'AXTextArea', 'Message body'), node(3, 'AXButton', 'Send')];
  const c = ctx(OUTLOOK, nodes, { focusedId: 2 });
  const d = classifyAndDecide(parseAction('key cmd+return'), c);
  assert.equal(d.risk, 'irreversible');
  assert.ok(d.facts.some((f) => f.label === 'To' && f.value === 'dana@example.com'));
  assert.equal(risk('key alt+s', c), 'irreversible');
  assert.equal(risk('key ctrl+r', c), 'irreversible');
  assert.equal(risk('key return', c), 'local', 'Return in the body is a new line');
});

test('Return in a dialog with no known default resolves to the risky button', () => {
  const nodes = [node(1, 'AXStaticText', 'Delete 3 items?'), node(2, 'AXButton', 'Delete'), node(3, 'AXButton', 'Cancel')];
  assert.equal(risk('key return', ctx(NOTEPAD, nodes)), 'irreversible');
  const safe = [node(1, 'AXButton', 'OK'), node(2, 'AXButton', 'Cancel')];
  assert.equal(risk('key return', ctx(NOTEPAD, safe)), 'local');
  // A focused button is what Return presses, whatever else is on screen.
  assert.equal(risk('key return', ctx(NOTEPAD, [node(1, 'AXButton', 'Cancel'), node(2, 'AXButton', 'Delete')], { focusedId: 1 })), 'local');
});

test('File Explorer: delete keys, the Run box and the address bar', () => {
  assert.equal(risk('key forwarddelete', ctx(EXPLORER, [])), 'notable');
  assert.equal(risk('key shift+forwarddelete', ctx(EXPLORER, [])), 'irreversible');
  assert.equal(risk('key win+r', ctx(NOTEPAD, [])), 'irreversible');
  const run = ctx(EXPLORER, [node(1, 'AXComboBox', 'Open')], { focusedId: 1, title: 'Run' });
  assert.equal(risk('type "cmd /c del *"', run), 'irreversible');
  assert.equal(risk('key return', run), 'irreversible');
  const address = ctx(EXPLORER, [node(1, 'AXTextField', 'Address')], { focusedId: 1, title: 'Documents' });
  assert.equal(risk('set #1 "powershell"', address), 'irreversible');
  const search = ctx(EXPLORER, [node(1, 'AXTextField', 'Search Documents', { subrole: 'AXSearchField' })], { focusedId: 1, title: 'Documents' });
  assert.equal(risk('set #1 "report"', search), 'local');
});

test('terminals, floor apps, Settings pages and URL schemes', () => {
  assert.equal(risk('type "rm -rf ~"', ctx(TERMINAL, [], {})), 'irreversible');
  assert.equal(risk('key return', ctx(app('C:\\Windows\\System32\\cmd.exe', 'Command Prompt'), [])), 'irreversible');
  assert.equal(risk('press #1', ctx(app('C:\\Windows\\System32\\consent.exe', 'Consent UI'), [node(1, 'AXButton', 'Yes')])), 'floor');
  assert.equal(risk('press #1', ctx(app('C:\\x\\Thing.exe', 'User Account Control'), [node(1, 'AXButton', 'Yes')])), 'floor');
  assert.equal(risk('open_app "Registry Editor"', { ...ctx(NOTEPAD, []), resolvedBundleId: 'C:\\Windows\\regedit.exe' }), 'floor');
  assert.equal(risk('press #1', ctx(SETTINGS, [node(1, 'AXButton', 'Location')], { title: 'Privacy & security' })), 'floor');
  assert.equal(risk('press #1', ctx(SETTINGS, [node(1, 'AXButton', 'Windows Hello')], { title: 'Sign-in options' })), 'floor');
  assert.equal(risk('press #1', ctx(SETTINGS, [node(1, 'AXCheckBox', 'Dark mode')], { title: 'Personalization' })), 'notable');
  for (const url of ['ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'ms-settings:privacy', 'file:///C:/', 'shell:startup', 'ms-appinstaller:?source=x']) {
    assert.equal(risk(`open_url "${url}"`, ctx(NOTEPAD, [])), 'floor', url);
  }
  assert.equal(risk('open_url "https://example.com"', ctx(NOTEPAD, [])), 'local');
});

test('the shortcut table is the Windows one', () => {
  assert.equal(risk('key cmd+q', ctx(NOTEPAD, [])), 'notable', 'alt+f4 quits');
  assert.equal(risk('key alt+f4', ctx(NOTEPAD, [])), 'notable');
  assert.equal(risk('key win+l', ctx(NOTEPAD, [])), 'notable');
  assert.equal(risk('key cmd+c', ctx(EXPLORER, [])), 'local');
  assert.equal(risk('key ctrl+shift+delete', ctx(app('C:\\x\\msedge.exe', 'Microsoft Edge'), [])), 'irreversible');
});

test('fast paths on Windows: no macOS scripts, screenshot with the Windows key', () => {
  assert.deepEqual(matchFastPath('take a screenshot')?.actions, [{ kind: 'key', combo: 'win+printscreen', repeat: 1 }]);
  assert.equal(matchFastPath('set volume to 30'), null);
  assert.equal(matchFastPath('dark mode on'), null);
  assert.equal(matchFastPath('open notepad')?.actions[0]?.kind, 'open_app');
});

test('app names resolve through running apps, the Start menu and aliases', async () => {
  const running = [app('C:\\Windows\\System32\\notepad.exe', 'Notepad')];
  const installed = async () => [
    { name: 'Visual Studio Code', id: 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe' },
    { name: 'Calculator', id: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
  ];
  assert.equal((await resolveApp('Notepad', running, installed))?.bundleId, 'C:\\Windows\\System32\\notepad.exe');
  assert.equal((await resolveApp('visual studio', running, installed))?.bundleId, 'C:\\Users\\u\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe');
  assert.equal((await resolveApp('calculator', running, installed))?.bundleId, 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App');
  assert.equal((await resolveApp('chrome', running, installed))?.bundleId, 'chrome.exe');
  assert.equal((await resolveApp('mspaint', running, installed))?.bundleId, 'mspaint.exe');
  assert.equal((await resolveApp('Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', running))?.bundleId, 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App');
});

test('Windows tiers follow graphics memory, then RAM', () => {
  const GB = 2 ** 30;
  const pc = (vram: number, ram: number, name = 'GPU', vendorId = 0x10de) => ({ memBytes: ram * GB, chip: 'x64', gpus: [{ name, vramBytes: vram * GB, sharedBytes: 8 * GB, vendorId }] });
  assert.equal(detectTier(pc(8, 16)).tier, 'compact');
  assert.equal(detectTier(pc(12, 16)).tier, 'compact', '12 GB but only 16 GB RAM');
  assert.equal(detectTier(pc(8, 32)).tier, 'standard', 'Qwen4 with experts in RAM');
  assert.equal(detectTier(pc(16, 32)).tier, 'pro');
  assert.equal(detectTier(pc(24, 64)).tier, 'pro');
  assert.equal(detectTier(pc(32, 64)).tier, 'max');
  assert.equal(detectTier(pc(6, 64)).tier, 'standard', 'a 6 GB card runs Qwen4 with experts in 64 GB of RAM');
  assert.equal(detectTier(pc(4, 64)).tier, null);
  assert.equal(detectTier({ memBytes: 64 * GB, chip: 'x64', gpus: [] }).tier, null);
  assert.equal(detectTier(pc(96, 128, 'Radeon 8060S', 0x1002)).tier, 'max', 'unified memory');
  assert.equal(detectTier(pc(64, 128, 'Radeon 8060S', 0x1002)).tier, 'pro', 'unified memory');
  // macOS is unchanged.
  assert.equal(detectTier({ memBytes: 24 * GB, chip: 'Apple M4' }, 'darwin').tier, 'compact');
  assert.equal(detectTier({ memBytes: 128 * GB, chip: 'Apple M5 Max' }, 'darwin').tier, 'max');
});

test('deny list entries match Windows exe names and full ids', () => {
  assert.ok(onDenyList(['notepad.exe'], 'C:\\Windows\\System32\\notepad.exe'));
  assert.ok(onDenyList(['Notepad.EXE'], 'C:\\Windows\\System32\\NOTEPAD.EXE'));
  assert.ok(onDenyList(['com.apple.mail'], 'com.apple.mail'));
  assert.ok(!onDenyList(['notepad.exe'], 'C:\\Windows\\System32\\calc.exe'));
  assert.equal(risk('press #1', { ...ctx(NOTEPAD, [node(1, 'AXButton', 'OK')]), denyApps: ['notepad.exe'] }), 'floor');
});

// Ids and programs as a real PC reports them: the id need not name the exe.
const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const CHROME: AppInfo = { ...app('Chrome', 'Google Chrome'), exe: CHROME_EXE };
const NOTEPAD_PKG = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
const START_MENU = [
  { name: 'Google Chrome', id: 'appsfolder:Chrome', exe: CHROME_EXE },
  { name: 'Muse', id: 'appsfolder:Chrome._crx_hichoggbhebcgfpkjmohpcflhh', exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome_proxy.exe' },
  { name: 'Firefox', id: 'appsfolder:308046B0AF4A39CB', exe: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe' },
  { name: 'Notepad', id: NOTEPAD_PKG, exe: 'C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe\\Notepad\\Notepad.exe' },
  { name: 'File Explorer', id: 'appsfolder:Microsoft.Windows.Explorer', exe: 'explorer.exe' },
  { name: 'Vault', id: 'appsfolder:org.example.vault', exe: 'C:\\Program Files\\KeePassXC\\KeePassXC.exe' },
];

/** Core keeps the Start menu list for five minutes; step past that so this test's list is read. */
let later = Date.now();
function freshStartMenu(t: { mock: { timers: { enable(o: { apis: ['Date']; now: number }): void } } }): void {
  t.mock.timers.enable({ apis: ['Date'], now: (later += 10 * 60_000) });
}

test('denying chrome.exe matches Chrome by its program, whatever its id', () => {
  const deny = ['chrome.exe'];
  for (const id of ['Chrome', 'Chrome.UserData.Profile1', 'appsfolder:Chrome', CHROME_EXE]) {
    assert.ok(onDenyList(deny, { bundleId: id, exe: CHROME_EXE }), id);
    assert.equal(risk('press #1', { ...ctx({ ...CHROME, bundleId: id }, [node(1, 'AXButton', 'OK')]), denyApps: deny }), 'floor', id);
    assert.equal(risk('type "hi"', { ...ctx({ ...CHROME, bundleId: id }, []), denyApps: deny }), 'floor', id);
  }
  assert.ok(onDenyList(['Chrome'], 'appsfolder:Chrome'), 'a Start menu id is the running id');
  assert.ok(onDenyList([CHROME_EXE], CHROME), 'a full path');
  assert.ok(onDenyList(['WindowsTerminal.exe'], 'wt.exe'), 'a launcher');
  assert.ok(!onDenyList(deny, { bundleId: 'MSEdge', exe: 'C:\\x\\msedge.exe' }));
  assert.ok(!onDenyList([], CHROME));
});

test('a denied app that is not running is not opened, by name, alias or any id', async (t) => {
  freshStartMenu(t);
  const open = async (name: string, deny: string[], running: AppInfo[] = [NOTEPAD]) => {
    const r = await resolveApp(name, running, async () => START_MENU);
    assert.ok(r, name);
    return risk(`open_app ${JSON.stringify(name)}`, { ...ctx(NOTEPAD, []), denyApps: deny, resolvedBundleId: r.bundleId, resolvedExe: r.exe });
  };
  for (const name of ['Google Chrome', 'chrome', 'chrome.exe', 'appsfolder:Chrome', 'AppsFolder:chrome', CHROME_EXE, 'Muse']) {
    assert.equal(await open(name, ['chrome.exe']), 'floor', name);
    assert.equal(await open(name, ['firefox.exe']), 'local', name);
  }
  for (const name of ['Google Chrome', 'chrome']) {
    assert.equal(await open(name, ['chrome.exe'], [{ ...CHROME, bundleId: 'Chrome.UserData.Profile1' }]), 'floor', `${name}, running`);
  }
  assert.equal(await open('appsfolder:308046B0AF4A39CB', ['firefox.exe']), 'floor');
  assert.equal(await open(NOTEPAD_PKG, ['Notepad.exe'], []), 'floor', 'a packaged app');
  assert.equal(await open('File Explorer', ['explorer.exe']), 'floor');
  assert.equal(await open('Vault', []), 'floor', 'floor apps go by program too');
});

test('the safety tables match apps whose id does not name their program', () => {
  const outlook: AppInfo = { ...app('Microsoft.Office.OUTLOOK.EXE.15', 'Outlook'), exe: OUTLOOK.bundleId };
  const discord: AppInfo = { ...app('com.squirrel.Discord.Discord', 'Discord'), exe: 'C:\\Users\\u\\AppData\\Local\\Discord\\Discord.exe' };
  const prompt: AppInfo = { ...app('Microsoft.AutoGenerated.{248FB25F-9713-1FFD-73CC-491004A1A675}', 'Command Prompt'), exe: 'C:\\Windows\\System32\\cmd.exe' };
  const explorer: AppInfo = { ...app('Microsoft.Windows.Explorer', 'Windows Explorer'), exe: EXPLORER.bundleId };
  const vault: AppInfo = { ...app('org.example.vault', 'Vault'), exe: 'C:\\x\\KeePassXC.exe' };
  assert.ok(SENSITIVE_APPS.has(outlook) && SENSITIVE_APPS.has(discord) && SENSITIVE_APPS.has(explorer));
  assert.ok(TERMINAL_APPS.has(prompt));
  assert.ok(FLOOR_APPS.has(vault));
  assert.equal(risk('key ctrl+return', ctx(outlook, [node(1, 'AXTextArea', 'Message body')], { focusedId: 1 })), 'irreversible');
  assert.equal(risk('key return', ctx(discord, [node(1, 'AXTextArea', 'Message #general')], { focusedId: 1 })), 'irreversible');
  assert.equal(risk('type "del *"', ctx(prompt, [])), 'irreversible');
  assert.equal(risk('press #1', ctx(vault, [node(1, 'AXButton', 'Copy')])), 'floor');
  assert.equal(risk('key return', ctx(explorer, [node(1, 'AXComboBox', 'Open')], { focusedId: 1, title: 'Run' })), 'irreversible');
  assert.equal(risk('key forwarddelete', ctx(explorer, [])), 'notable');
});

async function runDenied(front: AppInfo, replies: string[], installed: () => typeof START_MENU) {
  const d = new MockDriver();
  for (const info of [NOTEPAD, ...(front === NOTEPAD ? [] : [front])]) {
    d.addApp({ info: { ...info }, window: { title: 'Window' }, nodes: [{ id: 1, role: 'AXButton', label: info === CHROME ? 'Secret balance' : 'OK' }] });
  }
  d.activate(front.bundleId);
  const call = d.call.bind(d);
  d.call = (async (method: string, params: any) => {
    if (method === 'apps.installed') return installed();
    // Windows reports the running window's own id and program, not the id it was opened by.
    if (method === 'apps.open') {
      d.addApp({ info: { ...CHROME }, window: { title: 'Bank' }, nodes: [{ id: 2, role: 'AXButton', label: 'Secret balance' }] });
      return call('apps.open', { bundleId: CHROME.bundleId });
    }
    return call(method as 'hello', params);
  }) as typeof d.call;
  const seen: string[] = [];
  const pilot: Pilot = {
    vision: false,
    async complete(c) {
      seen.push(c.messages.map((m) => String(m.content)).join('\n'));
      return { text: replies.shift() ?? 'fail "script exhausted"', reasoning: '', finishReason: 'stop', timings: { promptTokens: 1, promptEvaluated: 1, promptMs: 1, predictedTokens: 1, predictedMs: 1, totalMs: 1, firstTokenMs: 1 } };
    },
  };
  const settings = { ...DEFAULT_SETTINGS, denyApps: ['chrome.exe'] };
  await new TaskSession({
    driver: d, pilot, profile: loadProfile('compact'), settings: () => settings, scripts: MOCK_SCRIPTS,
    emit: () => undefined, confirm: async () => true, audit: () => undefined, memory: () => null, protectedPaths: [], log: () => undefined,
  }, 'check the page').run();
  return { calls: d.calls.map((c) => c.method), seen: seen.join('\n') };
}

test('a task neither reads nor opens a denied app that has its own id', async (t) => {
  freshStartMenu(t);
  const reading = await runDenied(CHROME, ['> Look\npress #1', 'done "stopped"'], () => START_MENU);
  assert.match(reading.seen, /Wayward does not read or act in this app/);
  assert.doesNotMatch(reading.seen, /Secret balance/);
  assert.ok(!reading.calls.includes('ax.snapshot') && !reading.calls.includes('ax.perform'));

  const opening = await runDenied(NOTEPAD, ['> Open it\nopen_app "Google Chrome"', 'done "stopped"'], () => START_MENU);
  assert.ok(!opening.calls.includes('apps.open'));
  assert.match(opening.seen, /Google Chrome is on your deny list/);
});

test('a denied app is still not read when the Start menu could not say what it is', async (t) => {
  freshStartMenu(t);
  const r = await runDenied(NOTEPAD, ['> Open it\nopen_app "appsfolder:Elsewhere"', 'done "stopped"'], () => {
    throw new DriverError('failed', 'no Start menu', 'apps.installed');
  });
  assert.ok(r.calls.includes('apps.open'));
  assert.match(r.seen, /Wayward does not read or act in this app/);
  assert.doesNotMatch(r.seen, /Secret balance/);
});

test('Windows runs Qwen4 wherever it fits: on the GPU alone when a quant fits, else the smallest Q3 split with RAM', () => {
  const GB = 2 ** 30;
  const pc = (vram: number, ram: number) => ({ memBytes: ram * GB, gpus: [{ name: 'GPU', vramBytes: vram * GB, sharedBytes: 0, vendorId: 0x10de }] });
  assert.equal(qwen4ForPC(pc(8, 16)), null, 'too little RAM to split');
  assert.equal(qwen4ForPC(pc(4, 64)), null, 'GPU too small');
  assert.equal(qwen4ForPC({ memBytes: 64 * GB, gpus: [] }), null, 'no GPU');
  assert.equal(qwen4ForPC(pc(12, 16)), null, '16 GB of RAM keeps the 9B unless the GPU holds Qwen4');
  assert.equal(qwen4ForPC(pc(8, 24)), null, 'only a Q2 would fit: the 9B, never below Q3');
  // Split across GPU and RAM: the smallest quant, so the least goes to RAM.
  for (const [vram, ram] of [[6, 32], [8, 32], [12, 32], [12, 64], [16, 32], [16, 64]]) {
    assert.equal(qwen4ForPC(pc(vram!, ram!))?.quant, 'UD-IQ3_XXS', `${vram} GB / ${ram} GB`);
  }
  // A quant that fits the GPU alone beats a bigger one split across GPU and RAM, whatever the RAM.
  assert.equal(qwen4ForPC(pc(24, 64))?.quant, 'UD-IQ4_XS', 'RTX 4090');
  assert.equal(qwen4ForPC(pc(24, 32))?.quant, 'UD-IQ4_XS');
  assert.equal(qwen4ForPC(pc(24, 16))?.quant, 'UD-IQ4_XS');
  assert.equal(qwen4ForPC(pc(20, 64))?.quant, 'UD-IQ3_XXS');
  assert.equal(qwen4ForPC(pc(32, 32))?.quant, 'UD-Q4_K_XL', 'RTX 5090');
  // Never below Q3, on any PC.
  for (const vram of [6, 8, 10, 12, 16, 20, 24, 32, 48]) for (const ram of [16, 24, 32, 64, 128]) {
    const q = qwen4ForPC(pc(vram, ram))?.quant;
    if (q) assert.doesNotMatch(q, /Q[12]_|IQ[12]_/, `${vram}/${ram}: ${q}`);
  }
  const spec = qwen4ForPC(pc(16, 32))!;
  assert.equal(spec.dir, 'UD-IQ3_XXS');
  assert.equal(spec.file, 'Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf');
  assert.equal(spec.license, 'apache-2.0');

  // Every tier puts that Qwen4 first (Qwen4 whenever a quant fits) and keeps the 9B last.
  for (const tier of ['compact', 'standard', 'pro', 'max'] as const) {
    const p = adjustForMachine(loadProfile(tier), pc(16, 32), 'win32');
    assert.equal(p.pilot.candidates[0]!.quant, 'UD-IQ3_XXS', tier);
    assert.equal(p.pilot.candidates.filter((c) => c.name === 'Qwen4-35B-A3B').length, 1, tier);
    assert.equal(p.pilot.candidates.at(-1)!.name, 'Qwen3.5-9B', `${tier} keeps the 9B to fall back on`);
  }
  // Where Qwen4 doesn't fit, the profile keeps only what does.
  const small = adjustForMachine(loadProfile('pro'), pc(8, 16), 'win32');
  assert.deepEqual(small.pilot.candidates.map((c) => c.name), ['Qwen3.5-9B']);
  // macOS profiles are untouched.
  assert.deepEqual(adjustForMachine(loadProfile('pro'), { memBytes: 64 * GB }, 'darwin').pilot.candidates, loadProfile('pro').pilot.candidates);
});

test('a PC downloads the Qwen4 its GPU holds, even with less RAM than a Mac would need', () => {
  const GB = 2 ** 30;
  for (const [vram, ram, want] of [[24, 32, 'Qwen4-35B-A3B UD-IQ4_XS'], [24, 16, 'Qwen4-35B-A3B UD-IQ4_XS'], [12, 32, 'Qwen4-35B-A3B UD-IQ3_XXS'], [8, 16, 'Qwen3.5-9B Q4_K_M']] as const) {
    const info = { memBytes: ram * GB, gpus: [{ name: 'GPU', vramBytes: vram * GB, sharedBytes: 0, vendorId: 0x10de }] };
    const tier = detectTier({ ...info, chip: 'x' }, 'win32').tier ?? 'compact';
    const profile = adjustForMachine(loadProfile(tier), info, 'win32');
    const m = new ModelManager({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-pc-')), resourcesDir: null, profile, memBytes: info.memBytes, settings: () => ({}) as never, emit: () => {}, log: () => {} });
    const spec = m.downloadChoice().spec;
    assert.equal(`${spec.name} ${spec.quant}`, want, `${vram} GB / ${ram} GB`);
  }
});

test('split models download and load as a set', () => {
  assert.deepEqual(shardFiles('Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'), ['Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf']);
  assert.deepEqual(shardFiles('Qwen3.5-9B-Q4_K_M.gguf'), ['Qwen3.5-9B-Q4_K_M.gguf']);
});

test('llama-server fits layers to the GPU on Windows, offloads everything on a Mac', () => {
  const base = { binary: 'llama-server', model: 'm.gguf', ctx: 16384, slotDir: 's', logFile: 'l', alias: 'pilot' };
  const win = new LlamaServer({ ...base, fitTargetMiB: 1536 }).args();
  assert.ok(!win.includes('-ngl'));
  assert.equal(win[win.indexOf('--fit') + 1], 'on');
  assert.equal(win[win.indexOf('--fit-target') + 1], '1536');
  const mac = new LlamaServer(base).args();
  assert.equal(mac[mac.indexOf('-ngl') + 1], '999');
  assert.ok(!mac.includes('--fit'));
});

/** A desktop where Task Manager opens but Windows keeps Wayward out of it, as it runs as administrator. */
function elevatedScene(): MockDriver {
  const d = new MockDriver();
  d.addApp({ info: { ...NOTEPAD }, window: { title: 'Untitled' }, nodes: [{ id: 1, role: 'AXButton', label: 'OK' }] });
  const call = d.call.bind(d);
  d.call = (async (method: string, params: any) => {
    if (method === 'apps.open' && /taskmgr/i.test(params.bundleId)) {
      throw new DriverError('not_permitted', 'Taskmgr.exe runs as administrator, so Windows blocks Wayward from controlling it', method);
    }
    return call(method as 'hello', params);
  }) as typeof d.call;
  return d;
}

async function runElevated(replies: string[]) {
  const seen: string[] = [];
  const pilot: Pilot = {
    vision: false,
    async complete(c) {
      seen.push(String(c.messages.at(-1)!.content));
      return { text: replies.shift() ?? 'fail "script exhausted"', reasoning: '', finishReason: 'stop', timings: { promptTokens: 1, promptEvaluated: 1, promptMs: 1, predictedTokens: 1, predictedMs: 1, totalMs: 1, firstTokenMs: 1 } };
    },
  };
  const outcome = await new TaskSession({
    driver: elevatedScene(), pilot, profile: loadProfile('compact'), settings: () => DEFAULT_SETTINGS, scripts: MOCK_SCRIPTS,
    emit: () => undefined, confirm: async () => true, audit: () => undefined, memory: () => null, protectedPaths: [], log: () => undefined,
  }, 'tidy up my windows').run();
  return { outcome, seen };
}

test('an app running as administrator does not end the task or ask for macOS permissions', async () => {
  const { outcome, seen } = await runElevated(['> Look\nopen_app "taskmgr.exe"', 'done "Worked in Notepad instead"']);
  assert.equal(outcome.ok, true, outcome.summary);
  assert.match(seen[1], /Taskmgr\.exe runs as administrator/);
  assert.doesNotMatch(seen[1], /macOS|Accessibility|Screen Recording/);
});

test('running into an administrator app twice stops with the Windows reason', async () => {
  const { outcome } = await runElevated(['> Look\nopen_app "taskmgr.exe"', '> Again\nopen_app "taskmgr.exe"', 'done "no"']);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.summary, 'Taskmgr.exe runs as administrator, so Windows blocks Wayward from controlling it');
});
