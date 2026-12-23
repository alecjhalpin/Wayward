// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The HUD: a small non-activating panel just under the menu bar, top centre
 * of the display with the mouse. It never takes focus except in text-entry
 * and asking modes, and even then, as a non-activating panel, it becomes key
 * without activating Wayward, so the user's app stays frontmost (the Spotlight
 * model).
 *
 * It stays out of the way: unless the user can type or click an action in
 * it, clicks pass through to the app underneath, except over its own buttons
 * (the renderer reports that with `hud.hover`'s `control`). While Wayward
 * works it rests slightly translucent and comes up to full on hover.
 */

import { BrowserWindow, screen, systemPreferences, type Display } from 'electron';

import { CH_SEND, type HudView } from '../shared/ipc.ts';
import { scoped } from './log.ts';
import { createWindow, push, whenLoaded } from './windows.ts';

const log = scoped('hud');

export const HUD_WIDTH = 420;
/** The compact pill: one row with the badge. Keep in step with hud.css. */
const MIN_HEIGHT = 44;
const MAX_HEIGHT = 360;
/** Gap between the top of the work area (the menu bar's bottom edge; on Windows the screen top or a top taskbar) and the HUD. */
const TOP_GAP = 6;
/** Window opacity at rest while Wayward works and the pointer isn't on the HUD. */
const REST_OPACITY = 0.86;
const FADE_IN_MS = 140;
const FADE_OUT_MS = 160;
/** Longest wait for the renderer's first measurement before showing anyway. */
const FIRST_MEASURE_MS = 150;

function reducedMotion(): boolean {
  try {
    return systemPreferences.getAnimationSettings().prefersReducedMotion;
  } catch {
    return false;
  }
}

/** Modes the user types or clicks in; every other mode lets clicks through. */
function interactive(view: HudView | null): boolean {
  if (!view) return false;
  return view.mode === 'entry' || view.mode === 'asking' || (view.mode === 'error' && !!view.action);
}

export class Hud {
  private win: BrowserWindow | null = null;
  private view: HudView | null = null;
  private height = MIN_HEIGHT;
  /** True from the first non-hidden view until the window is ordered out. */
  private visible = false;
  /** Waiting for the renderer's first height before ordering the window in. */
  private revealPending = false;
  private revealTimer: NodeJS.Timeout | null = null;
  private fadeTimer: NodeJS.Timeout | null = null;
  private display: Display | null = null;
  private focusable = false;
  /** Whether the window currently takes mouse clicks (otherwise they pass through). */
  private capturing = false;
  private hovered = false;
  private overControl = false;
  snapshotMode = false;

  ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = createWindow('hud', 'hud', {
      width: HUD_WIDTH,
      height: this.height,
      // Windows has no non-activating panel; a toolbar window has no taskbar button or Alt-Tab entry.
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
      title: 'Wayward',
      acceptFirstMouse: true,
    });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setHiddenInMissionControl(true);
    }
    if (!this.snapshotMode) win.setContentProtection(true);
    win.setIgnoreMouseEvents(true, { forward: true });
    this.capturing = false;
    win.on('closed', () => {
      this.win = null;
      this.visible = false;
      this.revealPending = false;
      this.stopFade();
    });
    win.on('blur', () => {
      // Clicking elsewhere while typing a task closes the entry box.
      if (this.view?.mode === 'entry') this.onEntryBlur?.();
    });
    // The controller handles hud.hover too (it holds auto-hide); here it
    // drives click-through and the resting opacity.
    win.webContents.ipc.on(CH_SEND, (_event, raw: unknown) => {
      const cmd = raw as { type?: unknown; on?: unknown; control?: unknown } | null;
      if (!cmd || cmd.type !== 'hud.hover' || typeof cmd.on !== 'boolean') return;
      this.hovered = cmd.on;
      this.overControl = cmd.on && cmd.control === true;
      this.applyMouse();
      if (!this.revealPending) this.fade(this.restingOpacity(), FADE_IN_MS);
    });
    this.win = win;
    return win;
  }

  onEntryBlur: (() => void) | null = null;

  get window(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  get current(): HudView | null {
    return this.view;
  }

  isVisible(): boolean {
    return this.visible;
  }

  /** Bounds of the HUD (or where it would be), for placing the confirm card. */
  bounds(): Electron.Rectangle {
    const display = this.display ?? screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    return this.frameFor(display, this.height);
  }

  private frameFor(display: Display, height: number): Electron.Rectangle {
    const wa = display.workArea;
    return {
      x: Math.round(wa.x + (wa.width - HUD_WIDTH) / 2),
      y: Math.round(wa.y + TOP_GAP),
      width: HUD_WIDTH,
      height: Math.round(height),
    };
  }

  private get animate(): boolean {
    return !this.snapshotMode && !reducedMotion();
  }

  setView(view: HudView): void {
    const prevMode = this.view?.mode;
    this.view = view;
    const win = this.ensure();
    push(win, { kind: 'hud', view });
    if (view.mode === 'hidden') {
      this.setFocusable(false);
      this.overControl = false;
      this.hovered = false;
      this.applyMouse();
      if (!this.visible) return;
      if (this.revealPending) {
        // Never shown: nothing to fade.
        this.cancelReveal();
        win.hide();
        this.visible = false;
        return;
      }
      // Fade out (the renderer plays its exit meanwhile), then order out.
      this.fade(0, FADE_OUT_MS, () => {
        if (this.view?.mode !== 'hidden') return;
        win.hide();
        this.visible = false;
      });
      return;
    }
    this.applyMouse();
    const wantsFocus = view.mode === 'entry' || view.mode === 'asking';
    if (!this.visible) {
      // Place it before it shows, then wait for the renderer's height so it
      // appears at its final size instead of resizing in view.
      this.stopFade();
      this.display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      if (this.animate) win.setOpacity(0);
      win.setBounds(this.frameFor(this.display, this.height));
      this.visible = true;
      this.revealPending = true;
      void whenLoaded(win).then(() => {
        if (!this.revealPending) return;
        this.revealTimer = setTimeout(() => this.reveal(), FIRST_MEASURE_MS);
      });
      return;
    }
    if (this.revealPending) return;
    if (wantsFocus && !this.focusable) {
      this.setFocusable(true);
      win.focus();
    } else if (!wantsFocus && this.focusable) {
      this.setFocusable(false);
    }
    // Back from a fade-out that hadn't finished, or a change in resting opacity.
    if (prevMode !== view.mode) this.fade(this.restingOpacity(), FADE_IN_MS);
  }

  private reveal(): void {
    const win = this.window;
    const wasPending = this.revealPending;
    this.cancelReveal();
    if (!win || !wasPending || !this.view || this.view.mode === 'hidden') return;
    const wantsFocus = this.view.mode === 'entry' || this.view.mode === 'asking';
    if (wantsFocus) {
      this.setFocusable(true);
      win.show();
      win.focus();
    } else {
      win.showInactive();
    }
    this.fade(this.restingOpacity(), FADE_IN_MS);
  }

  private cancelReveal(): void {
    this.revealPending = false;
    if (this.revealTimer) clearTimeout(this.revealTimer);
    this.revealTimer = null;
  }

  private setFocusable(on: boolean): void {
    const win = this.window;
    if (!win || this.focusable === on) return;
    this.focusable = on;
    win.setFocusable(on);
    if (!on && win.isFocused()) win.blur();
  }

  /** Clicks land on the HUD only in interactive modes or over one of its controls. */
  private applyMouse(): void {
    const win = this.window;
    if (!win) return;
    const capture = this.view?.mode !== 'hidden' && (interactive(this.view) || this.overControl);
    if (capture === this.capturing) return;
    this.capturing = capture;
    if (capture) win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  }

  private restingOpacity(): number {
    if (this.snapshotMode || this.hovered) return 1;
    const mode = this.view?.mode;
    return mode === 'acting' || mode === 'thinking' ? REST_OPACITY : 1;
  }

  private stopFade(): void {
    if (this.fadeTimer) clearInterval(this.fadeTimer);
    this.fadeTimer = null;
  }

  /** Tween the window's opacity (instant with reduced motion). */
  private fade(target: number, ms: number, done?: () => void): void {
    const win = this.window;
    this.stopFade();
    if (!win) return;
    const from = win.getOpacity();
    if (!this.animate || Math.abs(from - target) < 0.01) {
      win.setOpacity(target);
      done?.();
      return;
    }
    const start = Date.now();
    this.fadeTimer = setInterval(() => {
      if (win.isDestroyed()) {
        this.stopFade();
        return;
      }
      const t = Math.min(1, (Date.now() - start) / ms);
      const eased = 1 - (1 - t) ** 3;
      win.setOpacity(from + (target - from) * eased);
      if (t >= 1) {
        this.stopFade();
        done?.();
      }
    }, 16);
  }

  level(level: number): void {
    push(this.window, { kind: 'level', level });
  }

  resize(contentHeight: number): void {
    const win = this.window;
    if (!win) return;
    const height = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.ceil(contentHeight)));
    const changed = Math.abs(height - this.height) >= 1;
    this.height = height;
    const display = this.display ?? screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const frame = this.frameFor(display, height);
    if (this.revealPending) {
      // First measurement after showing: size it while still invisible, then show.
      win.setBounds(frame, false);
      this.onResize?.(frame);
      this.reveal();
      return;
    }
    if (!changed) return;
    // The page reflows at once and an animated frame trails it by a few
    // frames, clipping or padding the content meanwhile. While a task runs
    // the height follows its steps, so snap there (issue #21).
    const running = this.view?.mode === 'thinking' || this.view?.mode === 'acting' || this.view?.mode === 'confirming';
    try {
      win.setBounds(frame, this.visible && this.animate && !running);
    } catch (error) {
      log.warn('resize failed', error);
    }
    this.onResize?.(frame);
  }

  onResize: ((frame: Electron.Rectangle) => void) | null = null;

  destroy(): void {
    this.stopFade();
    this.cancelReveal();
    this.window?.destroy();
  }
}
