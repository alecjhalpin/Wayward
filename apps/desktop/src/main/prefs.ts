// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * App-local preferences (things core doesn't own) and a mirror of the last
 * settings core reported, so the app can decide about onboarding and
 * hotkeys while core is still starting or down.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { Settings } from '@wayward/protocol';
import { DEFAULT_SETTINGS } from '@wayward/protocol';

import { validateCombo } from '../shared/hotkeys.ts';
import type { AppPrefs } from '../shared/ipc.ts';
import { scoped } from './log.ts';

const log = scoped('prefs');

export const DEFAULT_PREFS: AppPrefs = { entryHotkey: 'ctrl+alt+k', autoUpdate: true };

/** Bookkeeping the app keeps for itself (never sent to a renderer). */
export interface AppMeta {
  /** The app version that last ran, to notice an update (WaywardDriver is restarted then). */
  lastRunVersion?: string;
  /** sha256 of the bundled com.wayward.driver.plist at that time. */
  driverPlistHash?: string;
}

interface Stored {
  prefs: AppPrefs;
  lastSettings: Settings | null;
  meta: AppMeta;
}

/** Only known keys with the right types are stored. */
export function sanitizePrefsPatch(patch: unknown): Partial<AppPrefs> {
  const out: Partial<AppPrefs> = {};
  if (!patch || typeof patch !== 'object') return out;
  const p = patch as Record<string, unknown>;
  if (typeof p.entryHotkey === 'string' && !validateCombo(p.entryHotkey)) out.entryHotkey = p.entryHotkey;
  if (typeof p.autoUpdate === 'boolean') out.autoUpdate = p.autoUpdate;
  return out;
}

function storedMeta(raw: unknown): AppMeta {
  const out: AppMeta = {};
  if (!raw || typeof raw !== 'object') return out;
  const m = raw as Record<string, unknown>;
  if (typeof m.lastRunVersion === 'string' && m.lastRunVersion.length <= 64) out.lastRunVersion = m.lastRunVersion;
  if (typeof m.driverPlistHash === 'string' && /^[0-9a-f]{64}$/.test(m.driverPlistHash)) out.driverPlistHash = m.driverPlistHash;
  return out;
}

export class PrefsStore {
  private file: string;
  private data: Stored;

  constructor(dir: string) {
    this.file = path.join(dir, 'app-prefs.json');
    this.data = { prefs: { ...DEFAULT_PREFS }, lastSettings: null, meta: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Stored>;
      this.data = {
        prefs: { ...DEFAULT_PREFS, ...sanitizePrefsPatch(raw.prefs) },
        lastSettings: raw.lastSettings ? { ...DEFAULT_SETTINGS, ...raw.lastSettings } : null,
        meta: storedMeta(raw.meta),
      };
    } catch {
      /* first run */
    }
  }

  get prefs(): AppPrefs {
    return this.data.prefs;
  }

  get lastSettings(): Settings | null {
    return this.data.lastSettings;
  }

  get meta(): AppMeta {
    return this.data.meta;
  }

  setMeta(patch: AppMeta): void {
    this.data.meta = { ...this.data.meta, ...patch };
    this.save();
  }

  setPrefs(patch: Partial<AppPrefs>): AppPrefs {
    this.data.prefs = { ...this.data.prefs, ...patch };
    this.save();
    return this.data.prefs;
  }

  rememberSettings(settings: Settings): void {
    this.data.lastSettings = settings;
    this.save();
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (error) {
      log.warn('could not save prefs', error);
    }
  }
}
