// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Is a screen reader running? Electron's accessibility flag says so on
 * Windows (Narrator and NVDA set the system screen-reader flag). On macOS it
 * also turns on for any app that asks Wayward for its accessibility tree
 * (window managers, password managers, automation tools) and then stays on,
 * so there it only counts while the VoiceOver process is running, checked
 * every few seconds while the flag is up.
 */

import { execFile } from 'node:child_process';

import { app } from 'electron';

const POLL_MS = 4000;

function voiceOverRunning(): Promise<boolean> {
  return new Promise((resolve) => execFile('/usr/bin/pgrep', ['-x', 'VoiceOver'], (error) => resolve(!error)));
}

export class ScreenReaderWatch {
  private timer: NodeJS.Timeout | null = null;
  private last: boolean | null = null;
  private readonly onChange: (on: boolean) => void;

  constructor(onChange: (on: boolean) => void) {
    this.onChange = onChange;
    app.on('accessibility-support-changed', () => void this.check());
    // After the caller has finished constructing what onChange touches.
    setImmediate(() => void this.check());
  }

  private report(on: boolean): void {
    if (on === this.last) return;
    this.last = on;
    this.onChange(on);
  }

  private async check(): Promise<void> {
    const flag = app.isAccessibilitySupportEnabled();
    if (process.platform !== 'darwin') return this.report(flag);
    if (!flag) {
      this.stopPolling();
      return this.report(false);
    }
    this.report(await voiceOverRunning());
    // The flag stays up after VoiceOver quits (and may be up without it): keep looking.
    this.timer ??= setInterval(() => void this.check(), POLL_MS);
  }

  private stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.stopPolling();
  }
}
