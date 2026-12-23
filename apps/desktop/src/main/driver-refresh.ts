// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * After Wayward.app changed version (an update, or a new copy dragged into
 * Applications), make the WaywardDriver from the new bundle the one running.
 *
 * WaywardDriver is a launchd agent registered with SMAppService from inside
 * the bundle (Contents/Library/LaunchAgents/com.wayward.driver.plist), and it
 * outlives the app, so after Squirrel.Mac swaps the bundle the old driver
 * process is still up. On the first launch of a new version, before core
 * connects:
 * - the plist changed: re-register the agent (`wayward-bridge unregister` and
 *   `register`, as first-run setup does), since launchd reads it then;
 * - otherwise: `launchctl kickstart -k`, which stops the old process and
 *   starts the new binary.
 * Only when the agent is registered and enabled: a driver the user hasn't set
 * up yet is left for onboarding. The bundle id, Team ID and signing identity
 * don't change, so the Accessibility and Screen Recording grants carry over.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

import type { PrefsStore } from './prefs.ts';
import { scoped } from './log.ts';
import { driverRefreshPlan } from './updater-core.ts';

const log = scoped('driver-refresh');

const LABEL = 'com.wayward.driver';

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: `${stdout ?? ''}${stderr ?? ''}`.trim() });
    });
  });
}

function hashFile(file: string | null): string | null {
  if (!file) return null;
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

async function agentStatus(bridge: string): Promise<string> {
  const r = await run(bridge, ['status'], 5000);
  try {
    return String(JSON.parse(r.out.split('\n').pop() ?? '{}').status ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

export async function refreshDriverAfterUpdate(opts: { prefs: PrefsStore; version: string; bridge: string | null; plist: string | null }): Promise<void> {
  const meta = opts.prefs.meta;
  const plistHash = hashFile(opts.plist);
  const plan = driverRefreshPlan({ previousVersion: meta.lastRunVersion ?? null, currentVersion: opts.version, previousPlistHash: meta.driverPlistHash ?? null, plistHash });
  const remember = () => opts.prefs.setMeta({ lastRunVersion: opts.version, ...(plistHash ? { driverPlistHash: plistHash } : {}) });
  if (plan === 'none') return;
  if (!opts.bridge) {
    remember();
    return;
  }
  const status = await agentStatus(opts.bridge);
  if (status !== 'enabled') {
    // Not set up (or waiting for approval): nothing old is running; setup registers this bundle's driver.
    log.info(`${meta.lastRunVersion ?? 'unknown'} → ${opts.version}: driver ${status}, nothing to restart`);
    remember();
    return;
  }
  if (plan === 'reregister') {
    log.info(`${meta.lastRunVersion ?? 'unknown'} → ${opts.version}: the driver's launchd plist changed; re-registering`);
    const off = await run(opts.bridge, ['unregister'], 15_000);
    if (!off.ok) log.warn(`unregister: ${off.out}`);
    const on = await run(opts.bridge, ['register'], 15_000);
    if (!on.ok) {
      // Leave the version unrecorded so the next launch tries again; core reports the driver state meanwhile.
      log.warn(`register: ${on.out}`);
      return;
    }
  } else {
    log.info(`${meta.lastRunVersion ?? 'unknown'} → ${opts.version}: restarting WaywardDriver from the new bundle`);
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) return;
  const kick = await run('/bin/launchctl', ['kickstart', '-k', `gui/${uid}/${LABEL}`], 10_000);
  if (!kick.ok) {
    log.warn(`launchctl kickstart: ${kick.out}`);
    return;
  }
  remember();
}
