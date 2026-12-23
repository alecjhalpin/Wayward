// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// Live smoke test for wayward-driver.exe on a real Windows desktop (CI runner or a PC).
//
//   node scripts/smoke-windows-driver.ts [path\to\wayward-driver.exe] [--out dir]
//
// Opens Notepad, observes it through UI Automation, types and reads the text back,
// checks the safety floor refuses what it must, then closes Notepad without saving.
// Writes a screenshot and the snapshots to --out (default: .\smoke-out) for review.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DriverError, ProcessDriver } from '../packages/driver-client/src/index.ts';
import type { AXNode, Snapshot } from '../packages/protocol/src/driver.ts';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outDir = resolve(outIdx >= 0 ? args[outIdx + 1]! : 'smoke-out');
const exe = resolve(args.find((a, i) => !a.startsWith('--') && i !== outIdx + 1) ?? 'native/driver-windows/target/release/wayward-driver.exe');
mkdirSync(outDir, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const results: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`;
  results.push(line);
  console.log(line);
  if (!ok) failures++;
}
async function expectError(name: string, code: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
    check(name, false, 'no error');
  } catch (e) {
    const got = e instanceof DriverError ? e.code : String(e);
    check(name, got === code, `got ${got}: ${(e as Error).message}`);
  }
}

const roles = (s: Snapshot) => {
  const counts = new Map<string, number>();
  for (const n of s.nodes) counts.set(n.role, (counts.get(n.role) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([r, c]) => `${r}:${c}`).join(' ');
};
const editor = (s: Snapshot): AXNode | undefined =>
  s.nodes.find((n) => n.role === 'AXTextArea') ?? s.nodes.find((n) => n.role === 'AXTextField' && !n.secure);

const driver = new ProcessDriver({
  command: exe,
  args: ['--stdio'],
  log: (level, message) => level !== 'debug' && console.log(`[driver ${level}] ${message}`),
});

const events: string[] = [];
let notepadPid: number | null = null;

try {
  const hello = await driver.connect();
  check('hello', (hello as any).platform === 'windows', `v${hello.version}, ${hello.system.chip}, ${Math.round(hello.system.memBytes / 2 ** 30)} GB, ${hello.system.osVersion}`);
  console.log('gpus:', JSON.stringify((hello.system as any).gpus));
  driver.on('appActivated', (d: any) => events.push(`appActivated ${d?.name}`));

  const displays = await driver.call('screen.displays', {});
  check('screen.displays', displays.length > 0, JSON.stringify(displays));

  const apps = await driver.call('apps.list', {});
  check('apps.list', Array.isArray(apps), `${apps.length} apps: ${apps.map((a) => a.name).slice(0, 8).join(', ')}`);

  const installed = await driver.call('apps.installed', {}, { timeoutMs: 15000 });
  writeFileSync(join(outDir, 'installed.json'), JSON.stringify(installed, null, 2));
  check('apps.installed', installed.length > 3, `${installed.length} apps, e.g. ${installed.slice(0, 6).map((a) => `${a.name} → ${a.id}`).join('; ')}`);

  const opened = await driver.call('apps.open', { bundleId: 'notepad.exe', timeoutMs: 15000 }, { timeoutMs: 20000 });
  notepadPid = opened.pid;
  check('apps.open notepad', !!opened.pid, `${opened.name} pid ${opened.pid} id ${opened.bundleId}`);

  const settled = await driver.call('screen.settle', { quietMs: 300, timeoutMs: 4000 }, { timeoutMs: 8000 });
  check('screen.settle', typeof settled.settled === 'boolean', JSON.stringify(settled));

  const front = await driver.call('apps.frontmost', {});
  check('apps.frontmost is notepad', front?.pid === opened.pid, `${front?.name} ${front?.pid}`);

  let snap = await driver.call('ax.snapshot', { scope: 'window', maxNodes: 400, viewportOnly: true }, { timeoutMs: 10000 });
  writeFileSync(join(outDir, 'snapshot-1.json'), JSON.stringify(snap, null, 2));
  check('ax.snapshot', snap.nodes.length > 3, `${snap.nodes.length} nodes in ${snap.elapsedMs} ms; ${roles(snap)}; title “${snap.window?.title}”`);
  check('snapshot has fingerprints', snap.nodes.every((n) => /^[0-9a-f]{10}$/.test(n.fp)));

  const edit = editor(snap);
  check('found the text area', !!edit, edit ? `#${edit.id} ${edit.role} “${edit.label ?? ''}”` : roles(snap));

  if (edit) {
    await driver.call('ax.focus', { id: edit.id, fp: edit.fp });
    const typed = await driver.call('input.type', { text: 'Hello from Wayward on Windows.', method: 'auto' });
    check('input.type', typed.ok, typed.method);
    await sleep(300);

    await driver.call('input.keys', { combo: 'cmd+a' });
    await driver.call('input.keys', { combo: 'cmd+c' });
    await sleep(200);
    const clip = await driver.call('clipboard.get', {});
    check('typed text reads back (clipboard)', clip.text === 'Hello from Wayward on Windows.', JSON.stringify(clip.text));

    snap = await driver.call('ax.snapshot', { scope: 'window' }, { timeoutMs: 10000 });
    const after = snap.nodes.find((n) => n.id === edit.id);
    check('same element keeps its id', !!after, after ? `value ${JSON.stringify(after.value ?? null)}` : 'gone');

    const set = await driver.call('ax.setValue', { id: edit.id, fp: edit.fp, value: 'Replaced by setValue.' });
    await sleep(200);
    await driver.call('input.keys', { combo: 'cmd+a' });
    await driver.call('input.keys', { combo: 'cmd+c' });
    await sleep(200);
    const clip2 = await driver.call('clipboard.get', {});
    check('ax.setValue', clip2.text === 'Replaced by setValue.', `${set.method} → ${JSON.stringify(clip2.text)}`);

    await expectError('stale fingerprint is refused', 'stale', () => driver.call('ax.focus', { id: edit.id, fp: '0000000000' }));
  }

  const found = await driver.call('ax.find', { query: 'File', maxResults: 3 }, { timeoutMs: 10000 });
  check('ax.find "File"', found.nodes.length > 0, found.nodes.map((n) => `${n.role} “${n.label}”`).join(', '));

  const bar = await driver.call('ax.snapshot', { scope: 'menubar' }, { timeoutMs: 10000 }).catch((e) => e as Error);
  check('menubar snapshot', !(bar instanceof Error), bar instanceof Error ? bar.message : `${bar.nodes.length} nodes; ${roles(bar)}`);

  const cap = await driver.call('screen.capture', { window: 'frontmost', maxDimension: 1280, quality: 0.7 });
  writeFileSync(join(outDir, 'notepad.jpg'), Buffer.from(cap.jpegBase64, 'base64'));
  check('screen.capture', cap.jpegBase64.length > 1000 && cap.jpegBase64.startsWith('/9j/'), `${cap.width}x${cap.height} region ${JSON.stringify(cap.region)}`);

  if (edit) {
    const at = await driver.call('ax.elementAt', { x: edit.frame[0] + 20, y: edit.frame[1] + 20 });
    check('ax.elementAt', !!at.node, `${at.node?.role} in ${at.app?.name}`);
  }

  // Safety floor: refused in the driver whatever core decides.
  await expectError('floor: regedit', 'floor', () => driver.call('apps.open', { bundleId: 'regedit.exe' }));
  await expectError('floor: javascript: URL', 'floor', () => driver.call('apps.openURL', { url: 'javascript:alert(1)' }));
  await expectError('floor: file: URL', 'floor', () => driver.call('apps.openURL', { url: 'file:///C:/Windows/System32/cmd.exe' }));

  const hk = await driver.call('hotkeys.register', { id: 'smoke', combo: 'ctrl+alt+shift+f11' }).catch((e) => e as Error);
  check('hotkeys.register', !(hk instanceof Error), hk instanceof Error ? hk.message : '');
  await driver.call('hotkeys.unregister', { id: 'smoke' });

  await driver.call('task.begin', { taskId: 'smoke' });
  await driver.call('task.end', { taskId: 'smoke' });
  check('task.begin/end', true);

  const secure = await driver.call('secure.status', {});
  check('secure.status', secure.secureInput === false, JSON.stringify(secure));

  // Close without saving: the Save dialog is a real modal to drive.
  await driver.call('input.keys', { combo: 'cmd+q' });
  await driver.call('screen.settle', { quietMs: 300, timeoutMs: 3000 }, { timeoutMs: 6000 });
  const dlg = await driver.call('ax.snapshot', { scope: 'window' }, { timeoutMs: 10000 });
  writeFileSync(join(outDir, 'snapshot-dialog.json'), JSON.stringify(dlg, null, 2));
  const dont = dlg.nodes.find((n) => n.role === 'AXButton' && /don.t save|no/i.test(n.label ?? ''));
  check('save dialog shows', !!dont, `modal ${dlg.window?.modal}, default #${dlg.window?.defaultButton ?? '-'}, cancel #${dlg.window?.cancelButton ?? '-'}; ${roles(dlg)}`);
  if (dont) {
    const pressed = await driver.call('ax.perform', { id: dont.id, fp: dont.fp });
    check('press “Don’t save”', pressed.ok, pressed.method);
    await sleep(1200);
    const list = await driver.call('apps.list', {});
    const still = list.some((a) => a.pid === notepadPid);
    check('notepad closed', !still);
    if (!still) notepadPid = null;
  }
  console.log('events:', events.join('; ') || '(none)');

  // Speech: `wayward-driver.exe --say -- text`, as packages/voice/src/speak.ts runs it.
  // A runner may have no audio device, so a failure here is reported, not counted.
  const say = spawnSync(exe, ['--say', '-r', '200', '--', 'Wayward smoke test.'], { encoding: 'utf8', timeout: 20000 });
  console.log(`say: exit ${say.status}${say.stderr ? ` (${say.stderr.trim()})` : ''}`);
  results.push(`INFO  --say exit ${say.status}`);
} catch (e) {
  check('unexpected error', false, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
} finally {
  driver.close();
  if (notepadPid) {
    try {
      process.kill(notepadPid);
    } catch {}
  }
  writeFileSync(join(outDir, 'results.txt'), results.join('\n') + '\n');
  console.log(`\n${results.length - failures}/${results.length} passed`);
  process.exitCode = failures ? 1 : 0;
}
