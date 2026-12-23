// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Which operating system core is driving, and the few things that differ by it
 * (docs/research/windows-port.md §4.2).
 *
 * The macOS behaviour is the default and stays byte-identical: every function
 * here returns today's macOS text when `os` is 'darwin'. WAYWARD_PLATFORM=win32
 * lets tests and the eval exercise the Windows path on a Mac.
 */

export type OS = 'darwin' | 'win32';

export function currentOS(): OS {
  const forced = process.env.WAYWARD_PLATFORM;
  if (forced === 'win32' || forced === 'darwin') return forced;
  return process.platform === 'win32' ? 'win32' : 'darwin';
}

/**
 * Turns a Mac-style combo into what it means on Windows, so the classifier and
 * the driver see the same keys. Mirrors native/driver-windows/src/keys.rs.
 * Pilots trained mostly on Mac data write cmd+…; on Windows that is Ctrl, except
 * for the shortcuts whose Windows equivalent is a different key.
 *
 * Input and output are normalized combos (modifiers in the order cmd ctrl alt shift win fn).
 */
export function windowsCombo(combo: string): string {
  const parts = combo.split('+');
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  const has = (m: string) => mods.has(m);
  if (has('cmd')) {
    const shift = has('shift') ? ['shift'] : [];
    if (key === 'q') return 'alt+f4';
    if (key === 'tab') return order(['alt', ...shift], 'tab');
    if (key === 'space') return 'win+s';
    if (key === 'left' || key === 'right') return order(shift, key === 'left' ? 'home' : 'end');
    if (key === 'up' || key === 'down') return order(['ctrl', ...shift], key === 'up' ? 'home' : 'end');
    if (key === 'm' && !has('shift') && !has('alt')) return 'win+down';
    if (key === 'z' && has('shift')) return 'ctrl+y';
    mods.delete('cmd');
    mods.add('ctrl');
  } else if (has('alt') && !has('ctrl') && !has('win') && ['left', 'right', 'delete', 'forwarddelete'].includes(key)) {
    // Option moves and deletes by word on a Mac; Ctrl does on Windows.
    mods.delete('alt');
    mods.add('ctrl');
  }
  mods.delete('fn');
  return order([...mods], key);
}

const MOD_ORDER = ['cmd', 'ctrl', 'alt', 'shift', 'win', 'fn'];
function order(mods: string[], key: string): string {
  const unique = [...new Set(mods)].sort((a, b) => MOD_ORDER.indexOf(a) - MOD_ORDER.indexOf(b));
  return [...unique, key].join('+');
}

/** An app as the driver reports it, or a bare id. */
export type AppRef = string | { bundleId: string; exe?: string | null };

/** Windows programs that only start another one, which is the one that shows the window. */
const WIN_LAUNCHERS: Record<string, string> = {
  'wt.exe': 'windowsterminal.exe',
  'calc.exe': 'calculatorapp.exe',
  'chrome_proxy.exe': 'chrome.exe', // web apps installed from the browser
  'msedge_proxy.exe': 'msedge.exe',
};

/**
 * Stable keys for an app. macOS bundle ids pass through. On Windows an id is an
 * AUMID ("Microsoft.WindowsTerminal_8wekyb3d8bbwe!App"), an exe path
 * ("C:\…\OUTLOOK.EXE") or a Start menu id ("appsfolder:Chrome"); the tables use
 * "pkg:<package name>" and "exe:<file name>", lower case. A desktop app may set
 * an AUMID that does not name its program ("Chrome", "Microsoft.Office.OUTLOOK.EXE.15"),
 * so pass the whole app where there is one: its exe counts as well as its id.
 */
export function appKeys(app: AppRef): string[] {
  if (typeof app === 'string') return idKeys(app);
  return app.exe ? [...new Set([...idKeys(app.bundleId), ...idKeys(app.exe)])] : idKeys(app.bundleId);
}

function idKeys(id: string): string[] {
  const keys = [id];
  const shell = /^appsfolder:(.+)$/i.exec(id);
  if (shell) keys.push(shell[1]!);
  const bang = id.indexOf('!');
  if (bang > 0 && !/[\\/]/.test(id)) {
    const family = id.slice(0, bang);
    keys.push(`pkg:${family.replace(/_[a-z0-9]{13}$/i, '').toLowerCase()}`);
  } else if (/[\\/]/.test(id) || /\.exe$/i.test(id)) {
    const file = id.split(/[\\/]/).pop()!.toLowerCase();
    keys.push(`exe:${file}`);
    if (Object.hasOwn(WIN_LAUNCHERS, file)) keys.push(`exe:${WIN_LAUNCHERS[file]}`);
  }
  return keys;
}

/** A set of app ids matched through appKeys(), so one table serves both systems. */
export class AppSet {
  private ids: Set<string>;
  constructor(...lists: Iterable<string>[]) {
    this.ids = new Set();
    for (const list of lists) for (const id of list) this.ids.add(id);
  }
  has(app: AppRef | undefined | null): boolean {
    if (!app) return false;
    return appKeys(app).some((k) => this.ids.has(k));
  }
  [Symbol.iterator](): Iterator<string> {
    return this.ids[Symbol.iterator]();
  }
  get size(): number {
    return this.ids.size;
  }
}

/**
 * True when an app is on the user's deny list. Entries are app ids as macOS reports
 * them, or on Windows also an exe name ("notepad.exe") as the app's picker stores it.
 */
export function onDenyList(list: readonly string[], app: AppRef | undefined | null): boolean {
  if (!app || !list.length) return false;
  const keys = new Set(appKeys(app).map((k) => k.toLowerCase()));
  return list.some((d) => {
    const entry = d.trim().toLowerCase();
    return keys.has(entry) || keys.has(`exe:${entry}`) || keys.has(`pkg:${entry}`);
  });
}
