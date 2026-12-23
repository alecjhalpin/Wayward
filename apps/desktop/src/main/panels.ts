// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The ordinary windows: onboarding, settings, and the practice sandbox.
 * These activate Wayward (they're where the user works with Wayward itself).
 */

import { app, BrowserWindow, nativeTheme, screen, type BrowserWindowConstructorOptions } from 'electron';

import type { Push } from '../shared/ipc.ts';
import { createWindow, push, whenLoaded } from './windows.ts';
import { t } from '../shared/i18n.ts';

/**
 * Windows has no vibrancy behind a hidden title bar: a normal framed window
 * with an opaque background in the theme's window colour (base.css --window-bg).
 */
function windowsChrome(): BrowserWindowConstructorOptions {
  return { backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1c1b' : '#fbfaf8', autoHideMenuBar: true };
}

function bringForward(win: BrowserWindow): void {
  app.focus({ steal: true });
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

export class Panels {
  onboarding: BrowserWindow | null = null;
  settings: BrowserWindow | null = null;
  sandbox: BrowserWindow | null = null;
  snapshotMode = false;
  onClosedOnboarding: (() => void) | null = null;

  private alive(win: BrowserWindow | null): win is BrowserWindow {
    return !!win && !win.isDestroyed();
  }

  openOnboarding(step?: number): BrowserWindow {
    if (!this.alive(this.onboarding)) {
      const win = createWindow('onboarding', 'onboarding', {
        width: 860,
        height: 600,
        minWidth: 760,
        minHeight: 540,
        resizable: false,
        fullscreenable: false,
        maximizable: false,
        ...(process.platform === 'win32'
          ? windowsChrome()
          : {
              titleBarStyle: 'hiddenInset',
              trafficLightPosition: { x: 18, y: 18 },
              vibrancy: 'sidebar',
              visualEffectState: 'followWindow',
              backgroundColor: '#00000000',
              transparent: true,
            }),
        title: t('Welcome to Wayward'),
      });
      win.on('closed', () => {
        this.onboarding = null;
        this.onClosedOnboarding?.();
      });
      this.onboarding = win;
      void whenLoaded(win).then(() => {
        if (step !== undefined) push(win, { kind: 'onboarding-step', step });
        win.center();
        if (!this.snapshotMode) bringForward(win);
        else win.showInactive();
      });
    } else {
      if (step !== undefined) push(this.onboarding, { kind: 'onboarding-step', step });
      if (!this.snapshotMode) bringForward(this.onboarding);
    }
    return this.onboarding;
  }

  openSettings(section?: string): BrowserWindow {
    if (!this.alive(this.settings)) {
      const win = createWindow('settings', 'settings', {
        width: 820,
        height: 620,
        minWidth: 720,
        minHeight: 520,
        fullscreenable: false,
        ...(process.platform === 'win32'
          ? windowsChrome()
          : {
              titleBarStyle: 'hiddenInset',
              trafficLightPosition: { x: 18, y: 18 },
              vibrancy: 'sidebar',
              visualEffectState: 'followWindow',
              backgroundColor: '#00000000',
              transparent: true,
            }),
        title: t('Wayward Settings'),
      });
      win.on('closed', () => {
        this.settings = null;
      });
      this.settings = win;
      void whenLoaded(win).then(() => {
        if (section) push(win, { kind: 'settings-section', section });
        win.center();
        if (!this.snapshotMode) bringForward(win);
        else win.showInactive();
      });
    } else {
      if (section) push(this.settings, { kind: 'settings-section', section });
      if (!this.snapshotMode) bringForward(this.settings);
    }
    return this.settings;
  }

  openSandbox(): BrowserWindow {
    if (this.alive(this.sandbox)) {
      if (!this.snapshotMode) bringForward(this.sandbox);
      return this.sandbox;
    }
    // A normal, titled window that the driver can see and act in (no content protection).
    const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = 560;
    const height = 420;
    const win = createWindow('sandbox', 'sandbox', {
      width,
      height,
      x: Math.round(wa.x + wa.width * 0.62 - width / 2),
      y: Math.round(wa.y + wa.height * 0.42 - height / 2),
      resizable: false,
      fullscreenable: false,
      maximizable: false,
      minimizable: true,
      title: t('Wayward Practice'),
      backgroundColor: '#00000000',
    });
    win.on('closed', () => {
      this.sandbox = null;
    });
    this.sandbox = win;
    void whenLoaded(win).then(() => {
      if (!this.snapshotMode) bringForward(win);
      else win.showInactive();
    });
    return win;
  }

  broadcast(message: Push): void {
    for (const win of [this.onboarding, this.settings]) push(win, message);
  }

  closeAll(): void {
    for (const win of [this.onboarding, this.settings, this.sandbox]) {
      if (this.alive(win)) win.destroy();
    }
  }
}
