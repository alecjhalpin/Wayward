// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// After installing Wayward on a Windows runner: is it running, did core connect to the
// driver, and what does the desktop look like? Writes logs and a screenshot to --out.
//
//   node scripts/smoke-windows-app.ts --out app-out

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ProcessDriver } from '../packages/driver-client/src/index.ts';

const args = process.argv.slice(2);
const outDir = resolve(args[args.indexOf('--out') + 1] ?? 'app-out');
mkdirSync(outDir, { recursive: true });
const local = process.env.LOCALAPPDATA!;
const installDir = join(local, 'Programs', 'Wayward');
const exe = join(installDir, 'Wayward.exe');
const driverExe = join(installDir, 'resources', 'driver', 'wayward-driver.exe');
const logDir = join(local, 'Wayward', 'Logs');
let failed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

check('installed', existsSync(exe), exe);
check('driver bundled', existsSync(driverExe));
check('llama-server bundled', existsSync(join(installDir, 'resources', 'llama', 'llama-server.exe')));

const tasks = () => execFileSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8' });
let running = false;
let connected = false;
for (let i = 0; i < 60 && !connected; i++) {
  running = /"Wayward\.exe"/i.test(tasks());
  const core = join(logDir, 'core.log');
  if (existsSync(core)) connected = /driver.*connected|WaywardDriver \d/i.test(readFileSync(core, 'utf8'));
  if (!connected) await sleep(1000);
}
check('Wayward.exe is running', running);
check('core connected to wayward-driver.exe', connected);
// Core logs "connected" as soon as the driver answers; tasklist can lag a moment behind that,
// so look for the driver process for a few seconds before calling it missing.
let driverRunning = false;
let lastTasks = '';
for (let i = 0; i < 10 && !driverRunning; i++) {
  lastTasks = tasks();
  driverRunning = /"wayward-driver\.exe"/i.test(lastTasks);
  if (!driverRunning) await sleep(1000);
}
const waywardTasks = lastTasks.split(/\r?\n/).filter((l) => /wayward/i.test(l)).map((l) => l.split(',')[0]).join(' ');
check('wayward-driver.exe is running', driverRunning, driverRunning ? '' : `wayward processes: ${waywardTasks || 'none'}`);
await sleep(8000);
const coreLog = existsSync(join(logDir, 'core.log')) ? readFileSync(join(logDir, 'core.log'), 'utf8') : '';
check('push-to-talk hotkey registered', !/push-to-talk hotkey/.test(coreLog));
const appLog = existsSync(join(logDir, 'app.log')) ? readFileSync(join(logDir, 'app.log'), 'utf8') : '';
check('tray icon tinted', !/could not tint/.test(appLog));

// A screenshot of the whole desktop through a second driver instance.
const driver = new ProcessDriver({ command: driverExe, args: ['--stdio'] });
try {
  await driver.connect();
  const displays = await driver.call('screen.displays', {});
  const f = displays[0]!.frame;
  const shot = await driver.call('screen.capture', { region: f, maxDimension: 1600, quality: 0.85 });
  writeFileSync(join(outDir, 'desktop.jpg'), Buffer.from(shot.jpegBase64, 'base64'));
  const apps = await driver.call('apps.list', {});
  console.log('windows:', apps.map((a) => a.name).join(', '));
} catch (e) {
  console.log(`screenshot: ${(e as Error).message}`);
} finally {
  driver.close();
}
process.exitCode = failed ? 1 : 0;
