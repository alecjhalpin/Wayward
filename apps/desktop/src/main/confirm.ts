// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The confirm card: a non-activating panel just below the HUD. It can't be
 * approved by accident: plain Return goes to the user's app (the card never
 * takes focus); approval is a click on Approve or the approve hotkey, which
 * is registered only while the card is up (see hotkeys.ts).
 */

import { BrowserWindow, screen } from 'electron';

import type { ConfirmRequest } from '@wayward/protocol';

import type { HudHotkeys } from '../shared/ipc.ts';
import { createWindow, push, whenLoaded } from './windows.ts';
import { HUD_WIDTH } from './hud.ts';
import { t } from '../shared/i18n.ts';

/** Same width as the HUD, so the card sits flush under it. */
export const CARD_WIDTH = HUD_WIDTH;

export class ConfirmCard {
  private win: BrowserWindow | null = null;
  private height = 300;
  private current: ConfirmRequest | null = null;
  private anchor: Electron.Rectangle | null = null;
  snapshotMode = false;

  get request(): ConfirmRequest | null {
    return this.current;
  }

  get window(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = createWindow('confirm', 'confirm', {
      width: CARD_WIDTH,
      height: this.height,
      type: process.platform === 'win32' ? 'toolbar' : 'panel',
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      vibrancy: 'hud',
      visualEffectState: 'active',
      hasShadow: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      roundedCorners: true,
      acceptFirstMouse: true,
      title: t('Wayward needs your OK'),
    });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setHiddenInMissionControl(true);
    }
    if (!this.snapshotMode) win.setContentProtection(true);
    win.on('closed', () => {
      this.win = null;
    });
    this.win = win;
    return win;
  }

  /** Place below the HUD frame (same display). */
  setAnchor(hudFrame: Electron.Rectangle): void {
    this.anchor = hudFrame;
    this.place();
  }

  private frame(): Electron.Rectangle {
    const anchor = this.anchor;
    if (anchor) {
      return {
        x: Math.round(anchor.x + (anchor.width - CARD_WIDTH) / 2),
        y: anchor.y + anchor.height + 10,
        width: CARD_WIDTH,
        height: this.height,
      };
    }
    const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    return { x: Math.round(wa.x + (wa.width - CARD_WIDTH) / 2), y: Math.round(wa.y + 60), width: CARD_WIDTH, height: this.height };
  }

  private place(): void {
    const win = this.window;
    if (win && this.current) win.setBounds(this.frame(), !this.snapshotMode);
  }

  show(request: ConfirmRequest, hotkeys: HudHotkeys): void {
    this.current = request;
    const win = this.ensure();
    void whenLoaded(win).then(() => {
      if (this.current?.confirmId !== request.confirmId) return;
      push(win, { kind: 'confirm', confirm: request, hotkeys });
      win.setBounds(this.frame());
      win.showInactive();
    });
  }

  resize(height: number): void {
    const h = Math.max(160, Math.min(640, Math.ceil(height)));
    if (Math.abs(h - this.height) < 1) return;
    this.height = h;
    this.place();
  }

  close(confirmId: string, approved: boolean, reason: string): void {
    if (this.current && this.current.confirmId !== confirmId) return;
    const win = this.window;
    this.current = null;
    if (!win) return;
    push(win, { kind: 'confirm-closed', confirmId, approved, reason });
    setTimeout(() => {
      if (!this.current && !win.isDestroyed()) win.hide();
    }, 220);
  }

  destroy(): void {
    this.window?.destroy();
  }
}
