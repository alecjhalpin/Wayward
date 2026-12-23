#!/usr/bin/env node
// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * `wayward` command line (PLAN §4, §5.11):
 *
 *   wayward run "rename the screenshots on my Desktop to trip-01…"
 *   wayward doctor            status of driver, permissions, models, voice
 *   wayward snapshot          print the front window as the pilot sees it
 *   wayward bench             calibrate prefill/decode; anonymous JSON for issues
 *   wayward models [prepare]  show or download the tier's models
 *   wayward memory [add "…" | rm N]
 *   wayward audit [YYYY-MM-DD]
 *   wayward mcp               run as an MCP server on stdio
 *   wayward uninstall         unregister the driver, reset grants, remove data
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import type { ConfirmRequest, CoreEvent } from '@wayward/protocol';
import { Wayward, logDirFor } from './wayward.ts';
import { currentOS } from './platform.ts';
import { compactObservation } from './observe/observe.ts';

const WINDOWS = currentOS() === 'win32';
const DATA_DIR =
  process.env.WAYWARD_DATA_DIR ??
  (WINDOWS ? path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Wayward') : path.join(os.homedir(), 'Library/Application Support/Wayward'));
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function findBridge(): string | null {
  if (WINDOWS) return null;
  const candidates = [
    process.env.WAYWARD_BRIDGE,
    '/Applications/Wayward.app/Contents/MacOS/wayward-bridge',
    path.join(os.homedir(), 'Applications/Wayward.app/Contents/MacOS/wayward-bridge'),
    path.join(REPO, 'native/driver-macos/build/wayward-bridge'),
  ];
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

function findResources(): string | null {
  if (WINDOWS) {
    const dir = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Wayward', 'resources');
    return fs.existsSync(path.join(dir, 'profiles')) ? dir : null;
  }
  for (const dir of ['/Applications/Wayward.app/Contents/Resources', path.join(os.homedir(), 'Applications/Wayward.app/Contents/Resources')]) {
    if (fs.existsSync(path.join(dir, 'profiles'))) return dir;
  }
  return null;
}

const tty = process.stdout.isTTY;
const c = {
  dim: (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
  green: (s: string) => (tty ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s: string) => (tty ? `\x1b[31m${s}\x1b[0m` : s),
  amber: (s: string) => (tty ? `\x1b[33m${s}\x1b[0m` : s),
};

function makeWayward(emit: (e: CoreEvent) => void): Wayward {
  return new Wayward({ dataDir: DATA_DIR, resourcesDir: findResources(), bridgePath: findBridge(), appVersion: 'cli', emit, voice: false, hotkeys: false });
}

async function confirmOnTerminal(req: ConfirmRequest, wayward: Wayward, autoYes: boolean): Promise<void> {
  const card = [
    '',
    `${req.risk === 'irreversible' ? c.red('■ Confirm') : c.amber('■ Confirm')} ${c.bold(req.title)}`,
    ...req.facts.map((f) => `  ${c.dim(f.label.padEnd(12))} ${f.value}`),
    `  ${c.dim('Request'.padEnd(12))} ${req.request}`,
  ].join('\n');
  console.log(card);
  if (autoYes && req.risk === 'notable') {
    console.log(c.dim('  (--yes: approving notable action)'));
    wayward.replyConfirm(req.confirmId, true);
    return;
  }
  if (!process.stdin.isTTY) {
    console.log(c.dim('  no terminal to confirm on: declined'));
    wayward.replyConfirm(req.confirmId, false);
    return;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`  Type "${req.verb}" to approve, anything else to cancel: `);
  rl.close();
  wayward.replyConfirm(req.confirmId, answer.trim().toLowerCase() === req.verb.toLowerCase());
}

async function cmdRun(args: string[]): Promise<number> {
  const autoYes = args.includes('--yes');
  const autonomyIdx = args.indexOf('--autonomy');
  const autonomy = autonomyIdx >= 0 ? args[autonomyIdx + 1] : undefined;
  const task = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--autonomy').join(' ').trim();
  if (!task) {
    console.error('usage: wayward run "what to do" [--autonomy ask|auto|full] [--yes]');
    return 2;
  }
  let wayward!: Wayward;
  const t0 = performance.now();
  const ms = () => c.dim(`${((performance.now() - t0) / 1000).toFixed(1)}s`.padStart(6));
  wayward = makeWayward((e) => {
    switch (e.type) {
      case 'task.phase':
        if (e.detail && (e.phase === 'thinking' || e.phase === 'acting')) console.log(`${ms()} ${c.dim('›')} ${e.detail}`);
        if (e.phase === 'paused') console.log(`${ms()} ${c.amber('paused')} ${e.detail ?? ''}`);
        break;
      case 'task.step': {
        const mark = e.step.outcome === 'ok' ? c.green('✓') : e.step.outcome === 'denied' ? c.red('⊘') : c.red('✕');
        console.log(`${ms()} ${mark} ${e.step.action}${e.step.risk !== 'local' ? c.dim(` [${e.step.risk}]`) : ''}${e.step.detail ? c.dim(`  ${e.step.detail.split('\n')[0].slice(0, 120)}`) : ''}`);
        break;
      }
      case 'task.ask':
        void (async () => {
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          const a = await rl.question(`${c.bold('?')} ${e.question} `);
          rl.close();
          void wayward.handle({ type: 'task.answer', text: a });
        })();
        break;
      case 'confirm.request':
        void confirmOnTerminal(e.confirm, wayward, autoYes);
        break;
      case 'model.progress':
        if (e.detail) console.log(`${ms()} ${c.dim(`model: ${e.detail}`)}`);
        break;
      case 'log':
        if (e.level === 'error' || e.level === 'warn') console.log(`${ms()} ${c.dim(`${e.level}: ${e.message}`)}`);
        break;
    }
  });
  if (autonomy === 'ask' || autonomy === 'auto' || autonomy === 'full') wayward.settings.set({ autonomy });
  await wayward.init();
  process.on('SIGINT', () => wayward.stopTask());
  try {
    const outcome = await wayward.runTask(task, 'cli');
    console.log(`${ms()} ${outcome.ok ? c.green('done') : c.red('not done')} ${outcome.summary}`);
    console.log(c.dim(`       ${outcome.turns} turns · ${outcome.steps} actions · ${outcome.promptTokens} prompt tokens (${outcome.evaluatedTokens} evaluated)${outcome.fastPath ? ` · fast path ${outcome.fastPath}` : ''}`));
    return outcome.ok ? 0 : 1;
  } catch (error) {
    console.error(c.red((error as Error).message));
    return 1;
  } finally {
    await wayward.shutdown();
  }
}

async function cmdDoctor(): Promise<number> {
  const wayward = makeWayward(() => undefined);
  await wayward.init();
  const s = wayward.status();
  const ok = (b: boolean | undefined) => (b ? c.green('yes') : c.red('no'));
  console.log(c.bold('Wayward doctor'));
  console.log(`  data         ${DATA_DIR}`);
  if (!WINDOWS) console.log(`  bridge       ${findBridge() ?? c.red('not found')}`);
  console.log(`  driver       ${s.driver === 'connected' ? c.green(s.driver) : c.red(s.driver)} ${c.dim(s.driverDetail ?? '')}`);
  if (s.permissions && !WINDOWS) {
    console.log(`  accessibility ${ok(s.permissions.accessibility)}   screen recording ${ok(s.permissions.screenRecording)}`);
  }
  console.log(`  machine      ${wayward.system?.chip ?? os.cpus()[0]?.model} · ${Math.round((wayward.system?.memBytes ?? os.totalmem()) / 2 ** 30)} GB`);
  console.log(`  tier         ${s.profile ?? c.red('none')}`);
  for (const m of s.models) console.log(`  ${m.role.padEnd(12)} ${m.name} ${c.dim(`[${m.state}]`)}${m.detail ? c.dim(` ${m.detail}`) : ''}`);
  const located = wayward.models?.model;
  if (located) console.log(c.dim(`               ${located.model}${located.mmproj ? `\n               ${located.mmproj}` : ''}`));
  const { findLlamaServer, llamaBuildNumber } = await import('./models/locate.ts');
  const llama = findLlamaServer(findResources());
  console.log(`  llama-server ${llama ? `${llama} ${c.dim(`(build ${llamaBuildNumber(llama)})`)}` : c.red('not found')}`);
  try {
    const voice: any = await import('@wayward/voice');
    const r = voice.resolveVoiceModels({ dataDir: DATA_DIR });
    console.log(`  voice        ${r.status === 'ready' ? c.green(`ready (${r.source})`) : c.red(r.message ?? 'missing')}`);
  } catch (error) {
    console.log(`  voice        ${c.red((error as Error).message)}`);
  }
  await wayward.shutdown();
  return s.driver === 'connected' ? 0 : 1;
}

async function cmdSnapshot(args: string[]): Promise<number> {
  const wayward = makeWayward(() => undefined);
  await wayward.init();
  if (!wayward.driver) {
    console.error(c.red(wayward.status().driverDetail ?? 'driver not connected'));
    await wayward.shutdown();
    return 1;
  }
  const budget = Number(args[0] ?? wayward.profile?.observationTokens ?? 1200);
  const snap = await wayward.driver.call('ax.snapshot', { scope: 'window', maxNodes: 700 });
  const obs = compactObservation(snap, { maxTokens: budget });
  console.log(obs.text);
  console.log(c.dim(`\n${snap.nodes.length} nodes in ${snap.elapsedMs} ms · ~${obs.tokens} tokens (budget ${budget})`));
  await wayward.shutdown();
  return 0;
}

async function cmdBench(): Promise<number> {
  const wayward = makeWayward((e) => {
    if (e.type === 'model.progress' && e.detail) console.error(c.dim(e.detail));
  });
  await wayward.init();
  const r = await wayward.models!.calibrate();
  const report = {
    wayward: '0.1.0',
    chip: wayward.system?.chip ?? os.cpus()[0]?.model,
    memGB: Math.round((wayward.system?.memBytes ?? os.totalmem()) / 2 ** 30),
    os: wayward.system?.osVersion ?? os.release(),
    tier: wayward.profile?.id,
    model: wayward.models?.model ? `${wayward.models.model.spec.name} ${wayward.models.model.spec.quant}` : null,
    ...r,
  };
  console.log(JSON.stringify(report, null, 2));
  await wayward.shutdown();
  return 0;
}

async function cmdModels(args: string[]): Promise<number> {
  const wayward = makeWayward((e) => {
    if (e.type === 'model.progress' && e.detail) process.stderr.write(`\r${e.detail}      `);
  });
  await wayward.init();
  if (args[0] === 'prepare') {
    await wayward.models!.prepare();
    await wayward.prewarm();
    console.error('');
  }
  for (const m of wayward.status().models) console.log(`${m.role}: ${m.name} [${m.state}]${m.detail ? ` ${m.detail}` : ''}`);
  await wayward.shutdown();
  return 0;
}

async function cmdMemory(args: string[]): Promise<number> {
  const { MemoryStore } = await import('./store.ts');
  const mem = new MemoryStore(DATA_DIR);
  if (args[0] === 'add' && args[1]) mem.add(args.slice(1).join(' '));
  else if (args[0] === 'rm' && args[1]) mem.remove(Number(args[1]) - 1);
  mem.list().forEach((f, i) => console.log(`${i + 1}. ${f.text}`));
  return 0;
}

async function cmdAudit(args: string[]): Promise<number> {
  const { AuditLog } = await import('./store.ts');
  const log = new AuditLog(DATA_DIR, () => 30);
  const day = args[0] ?? new Date().toISOString().slice(0, 10);
  for (const e of log.read(day)) {
    console.log(`${e.at.slice(11, 19)} ${e.kind.padEnd(8)} ${e.request ?? e.action ?? ''} ${c.dim([e.risk, e.verdict, e.outcome, e.detail].filter(Boolean).join(' · '))}`);
  }
  return 0;
}

function du(p: string): string {
  if (WINDOWS) return '';
  try {
    return execFileSync('/usr/bin/du', ['-sh', p], { encoding: 'utf8' }).split('\t')[0];
  } catch {
    return '0B';
  }
}

async function cmdUninstall(args: string[]): Promise<number> {
  const yes = args.includes('--yes');
  if (WINDOWS) {
    console.log(c.bold('This removes:'));
    console.log(`  ${DATA_DIR} (settings, memory, audit log, downloaded models)`);
    console.log(`  ${logDirFor()}`);
    if (!yes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const a = await rl.question('Type "uninstall" to continue: ');
      rl.close();
      if (a.trim() !== 'uninstall') return 1;
    }
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.rmSync(logDirFor(), { recursive: true, force: true });
    console.log(c.green('Removed. Uninstall Wayward from Settings › Apps to finish.'));
    return 0;
  }
  const bridge = findBridge();
  console.log(c.bold('This removes:'));
  console.log(`  WaywardDriver login item (launchd agent)`);
  console.log(`  macOS grants for com.wayward.app and com.wayward.driver (tccutil reset)`);
  console.log(`  ${DATA_DIR}  ${c.dim(du(DATA_DIR))} (settings, memory, audit log, downloaded models)`);
  console.log(`  ~/Library/Logs/Wayward`);
  console.log(c.dim('  Models used in place from Minnow, LM Studio or the Hugging Face cache are left alone.'));
  if (!yes) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const a = await rl.question('Type "uninstall" to continue: ');
    rl.close();
    if (a.trim() !== 'uninstall') return 1;
  }
  if (bridge) {
    try {
      console.log(execFileSync(bridge, ['unregister'], { encoding: 'utf8' }).trim());
    } catch (error) {
      console.log(c.dim(`unregister: ${(error as Error).message}`));
    }
  }
  for (const id of ['com.wayward.app', 'com.wayward.driver']) {
    try {
      execFileSync('/usr/bin/tccutil', ['reset', 'All', id], { stdio: 'ignore' });
    } catch {
      // nothing granted
    }
  }
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', 'com.wayward.audit'], { stdio: 'ignore' });
  } catch {
    // no key
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(path.join(os.homedir(), 'Library/Logs/Wayward'), { recursive: true, force: true });
  console.log(c.green('Removed. Drag Wayward.app to the Trash to finish.'));
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'run':
      return cmdRun(rest);
    case 'doctor':
      return cmdDoctor();
    case 'snapshot':
      return cmdSnapshot(rest);
    case 'bench':
      return cmdBench();
    case 'models':
      return cmdModels(rest);
    case 'memory':
      return cmdMemory(rest);
    case 'audit':
      return cmdAudit(rest);
    case 'mcp': {
      const { runMcpServer } = await import('./mcp.ts');
      await runMcpServer({ dataDir: DATA_DIR, bridgePath: findBridge(), resourcesDir: findResources() });
      return new Promise(() => undefined);
    }
    case 'uninstall':
      return cmdUninstall(rest);
    default:
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
      return cmd ? 2 : 0;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
  console.error(error);
  process.exit(1);
});
