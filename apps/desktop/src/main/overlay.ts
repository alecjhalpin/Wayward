// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The agent cursor overlay: one transparent, click-through, non-focusable
 * window per display, above everything. Every window gets every cursor and
 * highlight message in global coordinates and draws the part that falls on
 * its display, so a glide across monitors (including negative coordinates)
 * is seamless.
 *
 * The windows are only shown while a task draws something, and they are
 * excluded from capture (setContentProtection; the driver also filters
 * Wayward's windows out of ScreenCaptureKit).
 *
 * Coordinates: Electron places windows in DIPs (points). macOS AX frames are
 * points already, but the Windows driver is per-monitor DPI aware and reports
 * physical pixels, so on Windows every point and rect from core is converted
 * with screen.screenToDipRect first; at 125–200 % scaling they would otherwise
 * land that factor too far right and down.
 *
 * Each window reports its real position to its renderer: macOS may push a
 * window that starts at a display's top edge down below the menu bar when it
 * is shown, and drawing against the display's bounds would then put every
 * highlight that far too low.
 */

import { BrowserWindow, screen, type Display } from 'electron';

import type { Rect } from '@wayward/protocol';

import type { OverlayMsg } from '../shared/ipc.ts';
import { scoped } from './log.ts';
import { createWindow, push, whenLoaded } from './windows.ts';
import { t } from '../shared/i18n.ts';

const log = scoped('overlay');
const IDLE_HIDE_MS = 2500;

export class Overlay {
  private wins = new Map<number, BrowserWindow>();
  private shown = false;
  private hideTimer: NodeJS.Timeout | null = null;
  private highlightSeq = 0;
  private last: { x: number; y: number } | null = null;
  enabled = true;
  reducedMotion = false;
  snapshotMode = false;
  /** Points and rects from core are physical pixels (the Windows driver), not DIPs. */
  physicalCoords = false;

  start(): void {
    this.rebuild();
    // display-metrics-changed also fires for work-area changes (menu bar, Dock,
    // Stage Manager) and can arrive in bursts; rebuild once, and only if a
    // display's frame or scale actually changed.
    let timer: NodeJS.Timeout | null = null;
    const rebuild = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        this.rebuild();
      }, 200);
    };
    screen.on('display-added', rebuild);
    screen.on('display-removed', rebuild);
    screen.on('display-metrics-changed', rebuild);
  }

  private layoutKey = '';

  private rebuild(): void {
    const displays = screen.getAllDisplays();
    const key = displays.map((d) => `${d.id}:${d.bounds.x},${d.bounds.y},${d.bounds.width},${d.bounds.height}@${d.scaleFactor}`).join('|');
    if (key === this.layoutKey && [...this.wins.values()].every((w) => !w.isDestroyed())) return;
    this.layoutKey = key;
    const ids = new Set(displays.map((d) => d.id));
    for (const [id, win] of this.wins) {
      if (!ids.has(id)) {
        win.destroy();
        this.wins.delete(id);
      }
    }
    for (const display of displays) {
      const existing = this.wins.get(display.id);
      if (existing && !existing.isDestroyed()) {
        existing.setBounds(display.bounds);
        this.sendOrigin(existing);
        continue;
      }
      this.wins.set(display.id, this.create(display));
    }
    log.info(`overlay on ${displays.length} display(s)`);
  }

  private create(display: Display): BrowserWindow {
    const win = createWindow('overlay', 'overlay', {
      ...display.bounds,
      type: process.platform === 'win32' ? 'toolbar' : 'panel',
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      enableLargerThanScreen: true,
      roundedCorners: false,
      title: t('Wayward Cursor'),
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver', 2);
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setHiddenInMissionControl(true);
    }
    if (!this.snapshotMode) win.setContentProtection(true);
    // The system can move or resize the window (menu bar, display changes): keep the renderer's origin true.
    const resend = () => {
      if (!win.isDestroyed()) this.sendOrigin(win);
    };
    win.on('move', resend);
    win.on('resize', resend);
    void whenLoaded(win).then(() => {
      win.setBounds(display.bounds);
      this.sendOrigin(win);
      if (this.shown) this.showWindow(win, display.id);
    });
    return win;
  }

  /** The window's actual frame, which is what its renderer draws against. */
  private sendOrigin(win: BrowserWindow): void {
    const b = win.getBounds();
    push(win, { kind: 'overlay', msg: { kind: 'origin', x: b.x, y: b.y, width: b.width, height: b.height, reducedMotion: this.reducedMotion } });
  }

  /**
   * Shows one window without focus, then puts it back on its display's exact
   * bounds if showing moved it (macOS constrains windows below the menu bar
   * when they are ordered in), so highlights on the menu bar and the top edge
   * still line up.
   */
  private showWindow(win: BrowserWindow, displayId: number): void {
    win.showInactive();
    const display = screen.getAllDisplays().find((d) => d.id === displayId);
    if (!display) return;
    const b = win.getBounds();
    const d = display.bounds;
    if (b.x !== d.x || b.y !== d.y || b.width !== d.width || b.height !== d.height) {
      log.info(`overlay window moved to ${b.x},${b.y} ${b.width}x${b.height} on show; putting it back at ${d.x},${d.y} ${d.width}x${d.height}`);
      win.setBounds(d);
    }
    this.sendOrigin(win);
  }

  /** Core coordinates to Electron DIPs (identity on macOS; physical pixels on Windows). */
  private toDipPoint(x: number, y: number): { x: number; y: number } {
    if (!this.physicalCoords || process.platform !== 'win32') return { x, y };
    const p = screen.screenToDipPoint({ x, y });
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }

  private toDipRect(rect: Rect): Rect {
    if (!this.physicalCoords || process.platform !== 'win32') return rect;
    const r = screen.screenToDipRect(null, { x: rect[0], y: rect[1], width: rect[2], height: rect[3] });
    return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
  }

  private broadcast(msg: OverlayMsg): void {
    for (const win of this.wins.values()) push(win, { kind: 'overlay', msg });
  }

  private show(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (this.shown) return;
    this.shown = true;
    for (const [id, win] of this.wins) {
      if (!win.isDestroyed()) this.showWindow(win, id);
    }
  }

  private scheduleHide(ms = IDLE_HIDE_MS): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.shown = false;
      for (const win of this.wins.values()) {
        if (!win.isDestroyed()) win.hide();
      }
    }, ms);
  }

  cursor(rawX: number, rawY: number, label?: string, click?: boolean): void {
    if (!this.enabled || !Number.isFinite(rawX) || !Number.isFinite(rawY)) return;
    const { x, y } = this.toDipPoint(rawX, rawY);
    this.show();
    // The first point of a task starts at the real pointer, so the glide reads as "Wayward took a cursor".
    if (!this.last) {
      const p = screen.getCursorScreenPoint();
      this.broadcast({ kind: 'cursor', x: p.x, y: p.y });
    }
    this.last = { x, y };
    this.broadcast({ kind: 'cursor', x, y, ...(label ? { label } : {}), ...(click ? { click } : {}) });
  }

  highlight(rect: Rect, label?: string, ttlMs = 1800): void {
    if (!this.enabled || !Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return;
    this.show();
    this.highlightSeq += 1;
    this.broadcast({ kind: 'highlight', id: this.highlightSeq, rect: this.toDipRect(rect), ...(label ? { label } : {}), ttlMs: Math.max(300, Math.min(15_000, ttlMs)) });
  }

  clear(): void {
    this.last = null;
    this.broadcast({ kind: 'clear' });
    if (this.shown) this.scheduleHide(600);
  }

  windows(): BrowserWindow[] {
    return [...this.wins.values()].filter((w) => !w.isDestroyed());
  }

  windowFor(displayId: number): BrowserWindow | undefined {
    return this.wins.get(displayId);
  }

  setReducedMotion(on: boolean): void {
    this.reducedMotion = on;
    for (const win of this.windows()) this.sendOrigin(win);
  }

  destroy(): void {
    for (const win of this.wins.values()) win.destroy();
    this.wins.clear();
  }
}
