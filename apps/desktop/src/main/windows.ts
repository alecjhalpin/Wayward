// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Window factory with Wayward's defaults: sandboxed renderers, the one
 * preload, no navigation, no popups, and a role so IPC can check who's
 * talking.
 */

import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';

import type { Push, WindowRole } from '../shared/ipc.ts';
import { CH_PUSH } from '../shared/ipc.ts';
import { scoped } from './log.ts';
import { PRELOAD_PATH, rendererPage } from './paths.ts';

const log = scoped('windows');
const roles = new Map<number, WindowRole>();
const loaded = new WeakSet<BrowserWindow>();

export function roleOf(webContentsId: number): WindowRole | undefined {
  return roles.get(webContentsId);
}

export function createWindow(role: WindowRole, page: string, options: BrowserWindowConstructorOptions): BrowserWindow {
  const win = new BrowserWindow({
    show: false,
    ...options,
    webPreferences: {
      preload: PRELOAD_PATH,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: role === 'onboarding' || role === 'settings' || role === 'sandbox',
      backgroundThrottling: role === 'onboarding' || role === 'settings',
      ...options.webPreferences,
    },
  });
  const id = win.webContents.id;
  roles.set(id, role);
  win.once('closed', () => roles.delete(id));
  win.setMenu(null);
  const wc = win.webContents;
  wc.on('did-finish-load', () => loaded.add(win));
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  wc.on('will-redirect', (event) => event.preventDefault());
  wc.on('render-process-gone', (_event, details) => {
    log.error(`${role} renderer gone: ${details.reason} (${details.exitCode})`);
  });
  wc.on('console-message', (event) => {
    const { level, message } = event as unknown as { level: string; message: string };
    if (level === 'error' || level === 'warning') log.warn(`[${role} console] ${message}`);
  });
  void win.loadFile(rendererPage(page)).catch((error: unknown) => log.error(`load ${page} failed`, error));
  return win;
}

export function push(win: BrowserWindow | null | undefined, message: Push): void {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (wc.isDestroyed()) return;
  wc.send(CH_PUSH, message);
}

/** Resolves once the page has loaded (immediately if it already has). */
export function whenLoaded(win: BrowserWindow): Promise<void> {
  if (loaded.has(win)) return Promise.resolve();
  return new Promise((resolve) => win.webContents.once('did-finish-load', () => resolve()));
}
