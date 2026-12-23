// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// Times how fast the driver reads the screen: ax.snapshot of the front window,
// ax.find, and an idle screen.settle (nothing changing, so it measures the floor
// every action pays before Wayward looks again).
//
//   node scripts/bench-perception.ts <driver binary> [--runs 8] [--query "Search"] [--wait 3]
//
// macOS: native/driver-macos/.build/release/WaywardDriver (runs with --stdio, so the
// terminal needs Accessibility and Screen Recording). Windows: wayward-driver.exe.
// Bring the app to measure to the front during the --wait countdown.

import { resolve } from 'node:path';
import { ProcessDriver } from '../packages/driver-client/src/index.ts';

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const exe = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
if (!exe) {
  console.error('usage: node scripts/bench-perception.ts <driver binary> [--runs 8] [--query "Search"] [--wait 3]');
  process.exit(2);
}
const runs = Math.max(1, Number(opt('runs', '8')));
const query = opt('query', 'Search');
const waitSec = Number(opt('wait', '3'));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : NaN;
};

/** Times one call; a refusal (missing permission, a protected pane) is reported, not fatal. */
async function timed<T>(name: string, run: () => Promise<T>): Promise<{ ms: number; value: T } | null> {
  const t = performance.now();
  try {
    const value = await run();
    return { ms: performance.now() - t, value };
  } catch (error) {
    console.log(`${name} failed: ${(error as Error).message}`);
    return null;
  }
}

const driver = new ProcessDriver({ command: resolve(exe), args: ['--stdio'], log: () => undefined });
await driver.connect();
for (let i = waitSec; i > 0; i--) {
  console.error(`bring the app to the front… ${i}`);
  await sleep(1000);
}

const front = await driver.call('apps.frontmost', {});
console.log(`app: ${front?.name ?? '?'} (${front?.bundleId ?? '?'})`);

const snapWall: number[] = [];
const snapDriver: number[] = [];
let nodes = 0;
for (let i = 0; i < runs; i++) {
  const r = await timed('ax.snapshot', () => driver.call('ax.snapshot', { scope: 'window', maxNodes: 400, viewportOnly: true }));
  if (!r) break;
  snapWall.push(r.ms);
  snapDriver.push(r.value.elapsedMs);
  nodes = r.value.nodes.length;
}
const findWall: number[] = [];
let found = 0;
for (let i = 0; i < runs; i++) {
  const r = await timed('ax.find', () => driver.call('ax.find', { query, maxResults: 3 }));
  if (!r) break;
  findWall.push(r.ms);
  found = r.value.nodes.length;
}
const settleWall: number[] = [];
let settledCount = 0;
for (let i = 0; i < Math.min(runs, 5); i++) {
  const r = await timed('screen.settle', () => driver.call('screen.settle', { quietMs: 250, timeoutMs: 3000 }));
  if (!r) break;
  settleWall.push(r.ms);
  if (r.value.settled) settledCount++;
}

const fmt = (xs: number[]) => !xs.length ? 'not measured' : `median ${Math.round(median(xs))} ms (min ${Math.round(Math.min(...xs))}, max ${Math.round(Math.max(...xs))})`;
console.log(`ax.snapshot   ${fmt(snapWall)} · driver ${Math.round(median(snapDriver))} ms · ${nodes} nodes`);
console.log(`ax.find       ${fmt(findWall)} · "${query}" → ${found} match(es)`);
console.log(`screen.settle ${fmt(settleWall)} · settled ${settledCount}/${settleWall.length} (idle screen, quiet 250 ms)`);
driver.close();
process.exit(0);
