// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Wayward.app main process.
 *
 *   electron apps/desktop/dist/main.js [--mock-core]
 *
 * Env:
 *   WAYWARD_MOCK_CORE=1         use the scripted core (also --mock-core)
 *   WAYWARD_MOCK_ONBOARDED=1    mock starts as already onboarded
 *   WAYWARD_SNAPSHOT_DIR=<dir>  render every window state to PNGs there and quit
 */

import os from 'node:os';
import path from 'node:path';

import { app, BrowserWindow, ipcMain, Menu, safeStorage, screen } from 'electron';

import type { CoreCommand } from '@wayward/protocol';
import { apiUrl } from '@wayward/protocol';

import type { UiCommand, UiRequest } from '../shared/ipc.ts';
import { CH_INVOKE, CH_SEND } from '../shared/ipc.ts';
import { runningApps } from './apps.ts';
import { Controller } from './controller.ts';
import { CoreHost } from './core-host.ts';
import { cleanKey, KeyStore, listModels } from './keys.ts';
import type { CoreLink } from './core-link.ts';
import { refreshDriverAfterUpdate } from './driver-refresh.ts';
import { applyLanguage, installLanguageIpc, systemLanguages } from './language.ts';
import { LOG_DIR, scoped, setLogEcho } from './log.ts';
import { Mic } from './mic.ts';
import { MockCore } from './mock-core.ts';
import { bridgePath, CORE_ENTRY, resourcesDir, VOICE_CHILD } from './paths.ts';
import { PrefsStore } from './prefs.ts';
import { roleOf } from './windows.ts';

const log = scoped('main');

app.setName('Wayward');
app.setPath('userData', path.join(app.getPath('appData'), 'Wayward'));
if (process.platform === 'win32') {
  // Same id as electron-builder's appId, so the taskbar and notifications group with the installed shortcut.
  app.setAppUserModelId('com.wayward.app');
  // Logs are non-roaming on Windows (%LOCALAPPDATA%\Wayward\Logs), never under roaming AppData.
  app.setAppLogsPath(LOG_DIR);
}
setLogEcho(!app.isPackaged || !!process.env.WAYWARD_LOG_STDERR);

const snapshotDir = process.env.WAYWARD_SNAPSHOT_DIR || null;
const mock = !!snapshotDir || process.argv.includes('--mock-core') || process.env.WAYWARD_MOCK_CORE === '1';

if (!snapshotDir && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

process.on('uncaughtException', (error) => log.error('uncaught exception', error));
process.on('unhandledRejection', (reason) => log.error('unhandled rejection', reason));

let controller: Controller | null = null;
let quitting = false;

function buildLink(keys: KeyStore): CoreLink {
  if (mock) {
    log.info('using the mock core');
    return new MockCore(
      () => screen.getPrimaryDisplay().workArea,
      { onboarded: process.env.WAYWARD_MOCK_ONBOARDED === '1' },
    );
  }
  return new CoreHost({
    entry: CORE_ENTRY,
    // The system's preferred languages, so Settings › Voice › Language "Automatic" follows them.
    env: { WAYWARD_VOICE_CHILD: VOICE_CHILD, WAYWARD_APP_VERSION: app.getVersion(), WAYWARD_LOCALES: systemLanguages().join(',') },
    init: (): Extract<CoreCommand, { type: 'init' }> => ({
      type: 'init',
      dataDir: app.getPath('userData'),
      resourcesDir: resourcesDir(),
      bridgePath: bridgePath(),
      appVersion: app.getVersion(),
    }),
    afterInit: () => [{ type: 'secrets.set', secrets: keys.all() }],
  });
}

function installAppMenu(): void {
  if (process.platform !== 'darwin') {
    // No app menu on Windows: text fields handle Ctrl+C/V/A themselves, and windows show no menu bar.
    Menu.setApplicationMenu(null);
    return;
  }
  // Hidden (menu-bar app), but its key equivalents make ⌘C/⌘V/⌘A/⌘W work in text fields.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ]),
  );
}

function validCommand(raw: unknown): raw is UiCommand {
  if (!raw || typeof raw !== 'object') return false;
  const cmd = raw as Record<string, unknown>;
  if (typeof cmd.type !== 'string') return false;
  for (const key of ['text', 'confirmId', 'id', 'kind', 'pane', 'error', 'errorName', 'state', 'ref', 'provider']) {
    if (key in cmd && typeof cmd[key] !== 'string') return false;
  }
  if (typeof cmd.text === 'string' && cmd.text.length > 4000) return false;
  if ('height' in cmd && typeof cmd.height !== 'number') return false;
  if ('key' in cmd && cmd.key !== null && (typeof cmd.key !== 'string' || cmd.key.length > 4000)) return false;
  if ('approve' in cmd && typeof cmd.approve !== 'boolean') return false;
  if (cmd.type === 'mic.frame' && !(cmd.pcm instanceof Int16Array && typeof cmd.level === 'number')) return false;
  return true;
}

function installIpc(c: Controller): void {
  ipcMain.on(CH_SEND, (event, raw: unknown) => {
    if (!validCommand(raw)) {
      log.warn('dropped malformed UI command');
      return;
    }
    const role = roleOf(event.sender.id);
    c.handleUi(role, raw, () => BrowserWindow.fromWebContents(event.sender)?.close());
  });
  ipcMain.handle(CH_INVOKE, async (event, raw: UiRequest) => {
    const role = roleOf(event.sender.id);
    if (!role) throw new Error('unknown window');
    switch (raw?.type) {
      case 'state.get':
        return c.appState;
      case 'role.get':
        return role;
      case 'apps.running':
        if (role !== 'settings' && role !== 'onboarding') throw new Error('not allowed');
        return runningApps();
      case 'endpoint.models': {
        if (role !== 'settings') throw new Error('not allowed');
        const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, 500) : '';
        // A key typed but not saved yet, else the stored one.
        const key = cleanKey(raw.key) ?? c.storedKey(raw.keyRef);
        return listModels(url, key, apiUrl(url, 'models'));
      }
      default:
        throw new Error('unknown request');
    }
  });
}

async function main(): Promise<void> {
  await app.whenReady();
  log.info(`Wayward ${app.getVersion()} starting (electron ${process.versions.electron}, ${os.release()}, ${mock ? 'mock core' : 'real core'}${app.isPackaged ? ', packaged' : ''})`);
  if (process.platform === 'darwin') app.dock?.hide();
  installAppMenu();
  Mic.installPermissionHandlers();

  const prefs = new PrefsStore(app.getPath('userData'));
  installLanguageIpc();
  applyLanguage(prefs.lastSettings?.language);
  const keys = new KeyStore(app.getPath('userData'), {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (data) => safeStorage.decryptString(data),
  });
  if (app.isPackaged && !mock && process.platform === 'darwin') {
    // First launch after an update: make the new bundle's WaywardDriver the running one before core connects.
    try {
      await refreshDriverAfterUpdate({
        prefs,
        version: app.getVersion(),
        bridge: bridgePath(),
        plist: path.join(path.dirname(process.resourcesPath), 'Library', 'LaunchAgents', 'com.wayward.driver.plist'),
      });
    } catch (error) {
      log.warn('driver refresh after update failed', error);
    }
  }
  const c: Controller = new Controller({
    link: buildLink(keys),
    prefs,
    keys,
    snapshot: !!snapshotDir,
    // The Windows driver is per-monitor DPI aware: its frames are physical pixels.
    physicalCoords: process.platform === 'win32' && !mock,
    // Restart to Update: shut down as on any quit first, so nothing (core, mic,
    // a HUD update) reopens a window while Squirrel.Mac waits for them all to close.
    prepareQuitForUpdate: async () => {
      quitting = true;
      await closeDown(c);
    },
  });
  controller = c;
  installIpc(c);
  c.start();

  app.on('second-instance', () => c.openEntry());
  app.on('activate', () => c.panels.openSettings());
  app.on('window-all-closed', () => {
    /* menu-bar app: keep running */
  });

  if (snapshotDir) {
    const { runSnapshotTour } = await import('./snapshot.ts');
    try {
      await runSnapshotTour(c, snapshotDir);
    } catch (error) {
      log.error('snapshot tour failed', error);
    }
    app.exit(0);
  }
}

/** Stop core and the mic, then close every window. */
async function closeDown(c: Controller): Promise<void> {
  await c.shutdown().catch((error: unknown) => log.error('shutdown failed', error));
  c.hud.destroy();
  c.card.destroy();
  c.overlay.destroy();
  c.mic.destroy();
  c.panels.closeAll();
}

app.on('before-quit', (event) => {
  // Already shut down (quitting for an update): let the quit through.
  if (quitting || !controller) return;
  event.preventDefault();
  quitting = true;
  void closeDown(controller).finally(() => app.exit(0));
});

void main().catch((error: unknown) => {
  log.error('startup failed', error);
  app.exit(1);
});
