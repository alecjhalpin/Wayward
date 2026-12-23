// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Microphone capture runs in a hidden renderer (getUserMedia + AudioWorklet,
 * 16 kHz mono Int16 in 20 ms frames). This side starts and stops it and
 * forwards frames to core as `voice.audio`.
 *
 * The stream stays warm for 30 s after the last use so the next press starts
 * instantly; after that the tracks are released and the mic indicator goes
 * off.
 */

import { BrowserWindow, session, shell, systemPreferences } from 'electron';

import { scoped } from './log.ts';
import { createWindow, push, whenLoaded } from './windows.ts';
import { t } from '../shared/i18n.ts';

const log = scoped('mic');
const WARM_MS = 30_000;
const STOP_FLUSH_MS = 400;
/** Windows' microphone privacy page (the "Let desktop apps access your microphone" switch). */
export const WINDOWS_MIC_SETTINGS = 'ms-settings:privacy-microphone';

export type MicAccess = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown';

export class Mic {
  private win: BrowserWindow | null = null;
  private releaseTimer: NodeJS.Timeout | null = null;
  private stopWaiter: (() => void) | null = null;
  capturing = false;
  private flushing = false;
  onFrame: ((pcm: Int16Array, level: number) => void) | null = null;
  onError: ((message: string, name?: string) => void) | null = null;

  static access(): MicAccess {
    try {
      return systemPreferences.getMediaAccessStatus('microphone') as MicAccess;
    } catch {
      return 'unknown';
    }
  }

  static async request(): Promise<boolean> {
    if (process.platform === 'win32') {
      // Windows has no prompt to raise (askForMediaAccess is macOS-only): the switch
      // lives in Settings › Privacy & security › Microphone, so open that page.
      if (Mic.access() === 'granted') return true;
      try {
        await shell.openExternal(WINDOWS_MIC_SETTINGS);
      } catch (error) {
        log.warn('could not open the microphone settings', error);
      }
      return false;
    }
    try {
      return await systemPreferences.askForMediaAccess('microphone');
    } catch (error) {
      log.warn('askForMediaAccess failed', error);
      return false;
    }
  }

  /** Allow audio capture for the mic page only; deny every other permission. */
  static installPermissionHandlers(): void {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const isMicPage = wc.getURL().endsWith('/mic.html');
      const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes ?? [];
      const audioOnly = mediaTypes.every((t) => t === 'audio');
      callback(permission === 'media' && isMicPage && audioOnly);
    });
    ses.setPermissionCheckHandler((wc, permission) => {
      if (permission !== 'media') return false;
      return !!wc && wc.getURL().endsWith('/mic.html');
    });
  }

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = createWindow('mic', 'mic', {
      width: 200,
      height: 100,
      show: false,
      focusable: false,
      skipTaskbar: true,
      title: 'Wayward Microphone',
      webPreferences: { backgroundThrottling: false },
    });
    win.on('closed', () => {
      this.win = null;
      this.capturing = false;
    });
    this.win = win;
    return win;
  }

  /** Warm the window (not the microphone) at launch so the first press is quick. */
  preload(): void {
    this.ensure();
  }

  async start(): Promise<void> {
    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    const win = this.ensure();
    this.capturing = true;
    await whenLoaded(win);
    push(win, { kind: 'mic', command: 'start' });
  }

  /** Stop forwarding; resolves once the renderer flushed its last frame. */
  async stop(): Promise<void> {
    if (!this.capturing) return;
    this.capturing = false;
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    this.flushing = true;
    const flushed = new Promise<void>((resolve) => {
      this.stopWaiter = resolve;
      setTimeout(resolve, STOP_FLUSH_MS);
    });
    push(win, { kind: 'mic', command: 'stop' });
    await flushed;
    this.flushing = false;
    this.stopWaiter = null;
    this.scheduleRelease();
  }

  private scheduleRelease(): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      if (!this.capturing) push(this.win, { kind: 'mic', command: 'release' });
    }, WARM_MS);
  }

  handleFrame(pcm: Int16Array, level: number): void {
    if (!this.capturing && !this.flushing) return;
    if (!this.framesSeen) log.info('mic: first audio frame');
    this.framesSeen += 1;
    this.onFrame?.(pcm, level);
  }

  private framesSeen = 0;

  handleState(state: 'capturing' | 'stopped' | 'released' | 'error', error?: string, name?: string): void {
    log.info(`mic: ${state}`);
    if (state === 'capturing') this.framesSeen = 0;
    if (state === 'stopped') this.stopWaiter?.();
    if (state === 'error') {
      log.warn(`mic error: ${name ?? ''} ${error ?? ''}`);
      this.capturing = false;
      this.stopWaiter?.();
      this.onError?.(error ?? t('The microphone could not start.'), name);
    }
  }

  destroy(): void {
    this.win?.destroy();
  }
}
