// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Electron globalShortcut registrations. Push-to-talk and stop belong to
 * core (Carbon via the driver, with press and release). The app registers:
 *
 * - the text-entry shortcut (always);
 * - the approve shortcut, only while a confirm card is up;
 * - fallbacks for push-to-talk (as a toggle: globalShortcut has no release
 *   event) and stop, only while the driver isn't connected, so Wayward stays
 *   usable in development and in demo mode. They never double-register with
 *   the driver's Carbon hotkeys.
 */

import { globalShortcut } from 'electron';

import { toAccelerator } from '../shared/hotkeys.ts';
import { scoped } from './log.ts';

const log = scoped('hotkeys');

export class Hotkeys {
  private active = new Map<string, string>(); // id → accelerator
  readonly errors = new Set<string>();

  /** Register (or re-register with a new combo). Returns false if macOS refused. */
  set(id: string, combo: string | null, handler: () => void): boolean {
    const accel = combo ? toAccelerator(combo) : null;
    const existing = this.active.get(id);
    if (existing && existing === accel) return true;
    this.clear(id);
    if (!accel) return false;
    let ok = false;
    try {
      ok = globalShortcut.register(accel, handler);
    } catch (error) {
      log.warn(`invalid accelerator ${accel}`, error);
    }
    if (ok) {
      this.active.set(id, accel);
      this.errors.delete(id);
    } else {
      this.errors.add(id);
      log.warn(`could not register ${id} (${accel}); another app may own it`);
    }
    return ok;
  }

  clear(id: string): void {
    const accel = this.active.get(id);
    if (!accel) return;
    try {
      globalShortcut.unregister(accel);
    } catch {
      /* already gone */
    }
    this.active.delete(id);
  }

  has(id: string): boolean {
    return this.active.has(id);
  }

  clearAll(): void {
    globalShortcut.unregisterAll();
    this.active.clear();
  }
}
