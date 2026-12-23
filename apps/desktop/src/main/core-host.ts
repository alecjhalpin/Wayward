// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Runs wayward-core as an Electron utility process and keeps it running.
 *
 * - `init` is always the first message after each spawn; commands sent while
 *   core is down are queued (except audio, which is dropped: stale speech is
 *   worse than none).
 * - Crashes restart with exponential backoff (0.5 s → 30 s). A process that
 *   stayed up for a minute resets the backoff. Eight crashes inside five
 *   minutes stop the retries until the user asks for a restart.
 */

import fs from 'node:fs';

import { utilityProcess, type UtilityProcess } from 'electron';

import type { CoreCommand, CoreEvent } from '@wayward/protocol';

import type { CoreLink, CoreLinkStatus } from './core-link.ts';
import { scoped } from './log.ts';
import { t } from '../shared/i18n.ts';

const log = scoped('core');

export interface CoreHostOptions {
  entry: string;
  init: () => Extract<CoreCommand, { type: 'init' }>;
  /** Sent right after init on every spawn (API keys, which core keeps in memory only). */
  afterInit?: () => CoreCommand[];
  env: Record<string, string>;
}

const MAX_QUEUE = 200;
const STABLE_MS = 60_000;
const CRASH_WINDOW_MS = 5 * 60_000;
const MAX_CRASHES = 8;

export class CoreHost implements CoreLink {
  readonly mock = false;
  private child: UtilityProcess | null = null;
  private queue: CoreCommand[] = [];
  private eventListeners: ((e: CoreEvent) => void)[] = [];
  private statusListeners: ((s: CoreLinkStatus) => void)[] = [];
  private current: CoreLinkStatus = { state: 'starting', attempt: 0 };
  private retryTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private crashes: number[] = [];
  private attempt = 0;
  private stopping = false;
  private ready = false;
  private readonly opts: CoreHostOptions;

  constructor(opts: CoreHostOptions) {
    this.opts = opts;
  }

  onEvent(listener: (e: CoreEvent) => void): void {
    this.eventListeners.push(listener);
  }

  onStatus(listener: (s: CoreLinkStatus) => void): void {
    this.statusListeners.push(listener);
  }

  status(): CoreLinkStatus {
    return this.current;
  }

  private setStatus(next: CoreLinkStatus): void {
    this.current = next;
    for (const l of this.statusListeners) l(next);
  }

  start(): void {
    this.stopping = false;
    if (!fs.existsSync(this.opts.entry)) {
      log.warn(`core entry missing at ${this.opts.entry}; run the build or use --mock-core`);
      this.setStatus({ state: 'missing', attempt: 0, detail: 'Wayward’s engine isn’t built. Run npm run build:app, or start with --mock-core.' });
      return;
    }
    this.spawn();
  }

  private spawn(): void {
    this.ready = false;
    this.attempt += 1;
    this.setStatus({ state: this.attempt > 1 ? 'restarting' : 'starting', attempt: this.attempt });
    log.info(`spawning wayward-core (attempt ${this.attempt})`);
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(this.opts.entry, [], {
        serviceName: 'wayward-core',
        stdio: 'pipe',
        env: { ...process.env, ...this.opts.env } as Record<string, string>,
      });
    } catch (error) {
      log.error('fork failed', error);
      this.onExit(-1);
      return;
    }
    this.child = child;
    child.stdout?.on('data', (chunk: Buffer) => this.pipeLog('info', chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.pipeLog('warn', chunk));
    child.on('spawn', () => {
      log.info(`wayward-core pid ${child.pid}`);
      child.postMessage(this.opts.init());
      for (const cmd of this.opts.afterInit?.() ?? []) child.postMessage(cmd);
      child.postMessage({ type: 'settings.get' } satisfies CoreCommand);
      child.postMessage({ type: 'status.get' } satisfies CoreCommand);
      for (const cmd of this.queue.splice(0)) child.postMessage(cmd);
      this.stableTimer = setTimeout(() => {
        this.attempt = 0;
      }, STABLE_MS);
    });
    child.on('message', (message: unknown) => this.onMessage(message));
    child.on('error', (type, location) => {
      log.error(`wayward-core fatal error: ${type} at ${location}`);
    });
    child.on('exit', (code) => {
      if (this.child === child) this.onExit(code);
    });
  }

  private pipeLog(level: 'info' | 'warn', chunk: Buffer): void {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) log[level](`[stdio] ${line}`);
    }
  }

  private onMessage(message: unknown): void {
    if (!message || typeof message !== 'object' || typeof (message as { type?: unknown }).type !== 'string') {
      log.warn('ignoring malformed message from core');
      return;
    }
    const event = message as CoreEvent;
    if (event.type === 'ready' && !this.ready) {
      this.ready = true;
      this.setStatus({ state: 'up', attempt: this.attempt });
    }
    for (const l of this.eventListeners) {
      try {
        l(event);
      } catch (error) {
        log.error(`listener failed on ${event.type}`, error);
      }
    }
  }

  private onExit(code: number): void {
    this.child = null;
    this.ready = false;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = null;
    if (this.stopping) {
      log.info(`wayward-core exited (${code})`);
      return;
    }
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    log.error(`wayward-core exited unexpectedly (code ${code}); crash ${this.crashes.length} in 5 min`);
    if (this.crashes.length >= MAX_CRASHES) {
      this.setStatus({
        state: 'failed',
        attempt: this.attempt,
        detail:
          process.platform === 'win32'
            ? t('Wayward’s engine crashed {0} times in a few minutes. Open the logs, then restart it from Wayward’s icon in the notification area.', this.crashes.length)
            : t('Wayward’s engine crashed {0} times in a few minutes. Open the logs, then restart it from the menu bar.', this.crashes.length),
      });
      return;
    }
    const delay = Math.min(30_000, 500 * 2 ** Math.max(0, this.attempt - 1));
    this.setStatus({
      state: 'restarting',
      attempt: this.attempt,
      nextRetryAt: now + delay,
      detail: t('Wayward’s engine stopped (code {0}). Restarting…', code),
    });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.spawn();
    }, delay);
  }

  send(cmd: CoreCommand): void {
    const child = this.child;
    if (child && child.pid !== undefined) {
      try {
        child.postMessage(cmd);
        return;
      } catch (error) {
        log.warn(`postMessage failed for ${cmd.type}`, error);
      }
    }
    if (cmd.type === 'voice.audio') return;
    if (this.queue.length >= MAX_QUEUE) this.queue.shift();
    this.queue.push(cmd);
  }

  restart(): void {
    log.info('manual restart requested');
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.crashes = [];
    this.attempt = 0;
    const child = this.child;
    if (child) {
      this.stopping = true;
      child.once('exit', () => {
        this.stopping = false;
        this.start();
      });
      child.kill();
    } else {
      this.start();
    }
  }

  async stop(timeoutMs = 2500): Promise<void> {
    this.stopping = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        log.warn('wayward-core did not exit in time; killing');
        child.kill();
        resolve();
      }, timeoutMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.postMessage({ type: 'shutdown' } satisfies CoreCommand);
      } catch {
        child.kill();
      }
    });
    this.child = null;
  }
}
