// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Resolves app names the pilot or user says ("Mail", "VS Code", "slack") to
 * bundle ids: running apps first, then an index of installed apps built from
 * Info.plists, then Spotlight.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AppInfo, InstalledApp } from '@wayward/protocol';
import { currentOS } from '../platform.ts';

const run = promisify(execFile);

const ALIASES: Record<string, string> = {
  'vs code': 'com.microsoft.VSCode',
  vscode: 'com.microsoft.VSCode',
  code: 'com.microsoft.VSCode',
  chrome: 'com.google.Chrome',
  'google chrome': 'com.google.Chrome',
  arc: 'company.thebrowser.Browser',
  settings: 'com.apple.systempreferences',
  'system settings': 'com.apple.systempreferences',
  'system preferences': 'com.apple.systempreferences',
  messages: 'com.apple.MobileSMS',
  imessage: 'com.apple.MobileSMS',
  calendar: 'com.apple.iCal',
  ical: 'com.apple.iCal',
  contacts: 'com.apple.AddressBook',
  terminal: 'com.apple.Terminal',
  iterm: 'com.googlecode.iterm2',
  finder: 'com.apple.finder',
  safari: 'com.apple.Safari',
  mail: 'com.apple.mail',
  notes: 'com.apple.Notes',
  reminders: 'com.apple.reminders',
  music: 'com.apple.Music',
  photos: 'com.apple.Photos',
  preview: 'com.apple.Preview',
  textedit: 'com.apple.TextEdit',
  slack: 'com.tinyspeck.slackmacgap',
  'app store': 'com.apple.AppStore',
  calculator: 'com.apple.calculator',
  maps: 'com.apple.Maps',
  facetime: 'com.apple.FaceTime',
  word: 'com.microsoft.Word',
  excel: 'com.microsoft.Excel',
  powerpoint: 'com.microsoft.Powerpoint',
  outlook: 'com.microsoft.Outlook',
  zoom: 'us.zoom.xos',
  spotify: 'com.spotify.client',
  xcode: 'com.apple.dt.Xcode',
  shortcuts: 'com.apple.shortcuts',
  pages: 'com.apple.iWork.Pages',
  numbers: 'com.apple.iWork.Numbers',
  keynote: 'com.apple.iWork.Keynote',
};

const APP_DIRS = ['/Applications', '/System/Applications', '/System/Applications/Utilities', '/Applications/Utilities', path.join(os.homedir(), 'Applications'), '/System/Library/CoreServices'];

let index: Map<string, string> | null = null;

function normalize(name: string): string {
  return name.toLowerCase().replace(/\.app$/, '').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** name → bundle id for installed apps, read from Info.plist (CFBundleIdentifier) with plutil-free XML/binary fallback via `defaults`. */
async function buildIndex(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const bundles: string[] = [];
  for (const dir of APP_DIRS) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) if (e.endsWith('.app')) bundles.push(path.join(dir, e));
  }
  await Promise.all(
    bundles.map(async (bundle) => {
      try {
        const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(bundle, 'Contents/Info.plist')], { timeout: 3000 });
        const id = stdout.trim();
        if (id) map.set(normalize(path.basename(bundle)), id);
      } catch {
        // unreadable bundle
      }
    }),
  );
  return map;
}

export async function warmAppIndex(): Promise<void> {
  if (currentOS() === 'win32') return;
  index ??= await buildIndex();
}

/** Windows: names people say → ids the driver opens (an exe Windows resolves, or an AUMID). */
const WIN_ALIASES: Record<string, string> = {
  chrome: 'chrome.exe',
  'google chrome': 'chrome.exe',
  edge: 'msedge.exe',
  'microsoft edge': 'msedge.exe',
  firefox: 'firefox.exe',
  notepad: 'notepad.exe',
  explorer: 'explorer.exe',
  'file explorer': 'explorer.exe',
  'windows explorer': 'explorer.exe',
  files: 'explorer.exe',
  finder: 'explorer.exe',
  word: 'winword.exe',
  excel: 'excel.exe',
  powerpoint: 'powerpnt.exe',
  outlook: 'outlook.exe',
  paint: 'mspaint.exe',
  wordpad: 'wordpad.exe',
  calculator: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
  settings: 'windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel',
  'system settings': 'windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel',
  'control panel': 'control.exe',
  terminal: 'wt.exe',
  'windows terminal': 'wt.exe',
  'command prompt': 'cmd.exe',
  cmd: 'cmd.exe',
  powershell: 'powershell.exe',
  'task manager': 'taskmgr.exe',
  'snipping tool': 'Microsoft.ScreenSketch_8wekyb3d8bbwe!App',
  photos: 'Microsoft.Windows.Photos_8wekyb3d8bbwe!App',
  camera: 'Microsoft.WindowsCamera_8wekyb3d8bbwe!App',
  clock: 'Microsoft.WindowsAlarms_8wekyb3d8bbwe!App',
  'sticky notes': 'Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App',
  store: 'Microsoft.WindowsStore_8wekyb3d8bbwe!App',
  'microsoft store': 'Microsoft.WindowsStore_8wekyb3d8bbwe!App',
};

let winIndex: InstalledApp[] | null = null;
let winIndexAt = 0;

type InstalledApps = () => Promise<InstalledApp[]>;

async function windowsIndex(installed?: InstalledApps): Promise<InstalledApp[]> {
  if (installed && (!winIndex || Date.now() - winIndexAt > 5 * 60_000)) {
    try {
      winIndex = await installed();
      winIndexAt = Date.now();
    } catch {
      winIndex ??= [];
    }
  }
  return winIndex ?? [];
}

/** Windows: the app, and the program its id starts, so the safety lists can match an id that does not name it. */
async function resolveWindowsApp(raw: string, running: AppInfo[], installed?: InstalledApps): Promise<{ bundleId: string; name: string; exe?: string | null } | null> {
  const found = await findWindowsApp(raw, running, installed);
  if (!found || /\.exe$/i.test(found.bundleId)) return found;
  const bare = (id: string) => id.replace(/^appsfolder:/i, '').toLowerCase();
  const id = bare(found.bundleId);
  const exe = running.find((a) => bare(a.bundleId) === id)?.exe ?? (await windowsIndex(installed)).find((a) => bare(a.id) === id)?.exe;
  return { ...found, exe };
}

/** Windows: running apps, then the Start menu's apps (from the driver), then aliases. */
async function findWindowsApp(raw: string, running: AppInfo[], installed?: InstalledApps): Promise<{ bundleId: string; name: string } | null> {
  // An id the driver gave out: an AUMID, an exe path or a shell id.
  if (/^[a-z]:\\|!|^appsfolder:/i.test(raw)) return { bundleId: raw, name: running.find((a) => a.bundleId === raw)?.name ?? raw };
  const n = normalize(raw.replace(/\.exe$/i, ''));
  const hit = running.find((a) => normalize(a.name) === n);
  if (hit) return { bundleId: hit.bundleId, name: hit.name };
  const apps = (await windowsIndex(installed)).map((a) => ({ ...a, n: normalize(a.name) }));
  const exact = apps.find((a) => a.n === n);
  if (exact) return { bundleId: exact.id, name: exact.name };
  if (WIN_ALIASES[n]) return { bundleId: WIN_ALIASES[n], name: raw };
  const prefix = apps.find((a) => a.n.startsWith(n) || (n.length >= 4 && n.startsWith(a.n)));
  if (prefix) return { bundleId: prefix.id, name: prefix.name };
  const partial = running.find((a) => normalize(a.name).includes(n)) ?? apps.find((a) => n.length >= 3 && a.n.includes(n));
  if (partial) return { bundleId: 'bundleId' in partial ? partial.bundleId : partial.id, name: partial.name };
  // A program name Windows resolves itself ("notepad", "mspaint").
  if (/^[a-z0-9_-]{2,40}$/i.test(raw.replace(/\.exe$/i, ''))) return { bundleId: `${raw.replace(/\.exe$/i, '')}.exe`, name: raw };
  return null;
}

const looksLikeBundleId = (s: string) => /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+){2,}$/.test(s);

export async function resolveApp(
  name: string,
  running: AppInfo[],
  installed?: InstalledApps,
): Promise<{ bundleId: string; name: string; exe?: string | null } | null> {
  const raw = name.trim();
  if (currentOS() === 'win32') return resolveWindowsApp(raw, running, installed);
  if (looksLikeBundleId(raw)) return { bundleId: raw, name: running.find((a) => a.bundleId === raw)?.name ?? raw };
  const n = normalize(raw);
  const hit = running.find((a) => normalize(a.name) === n);
  if (hit) return { bundleId: hit.bundleId, name: hit.name };
  if (ALIASES[n]) return { bundleId: ALIASES[n], name: raw };
  await warmAppIndex();
  const exact = index!.get(n);
  if (exact) return { bundleId: exact, name: raw };
  for (const [appName, id] of index!) if (appName.startsWith(n) || n.startsWith(appName)) return { bundleId: id, name: appName };
  const partial = running.find((a) => normalize(a.name).includes(n));
  if (partial) return { bundleId: partial.bundleId, name: partial.name };
  try {
    const { stdout } = await run('/usr/bin/mdfind', [`kMDItemContentType == "com.apple.application-bundle" && kMDItemDisplayName == "${raw.replace(/["\\*]/g, '')}*"cd`], { timeout: 3000 });
    const first = stdout.split('\n').find(Boolean);
    if (first) {
      const { stdout: id } = await run('/usr/bin/mdls', ['-raw', '-name', 'kMDItemCFBundleIdentifier', first], { timeout: 3000 });
      if (id && id !== '(null)') return { bundleId: id.trim(), name: path.basename(first, '.app') };
    }
  } catch {
    // Spotlight unavailable
  }
  return null;
}
