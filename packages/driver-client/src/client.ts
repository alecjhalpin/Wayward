// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Typed client for WaywardDriver.
 *
 * Talks newline-delimited JSON to a child process: `wayward-bridge` (which relays
 * to the driver's XPC service, so TCC grants belong to the signed launchd agent)
 * or, in development, `WaywardDriver --stdio`.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import {
  DRIVER_PROTOCOL_VERSION,
  type DriverErrorCode,
  type DriverEvents,
  type DriverMethodName,
  type Params,
  type Result,
} from '@wayward/protocol';

export class DriverError extends Error {
  code: DriverErrorCode | 'disconnected';
  method: string;
  constructor(code: DriverErrorCode | 'disconnected', message: string, method: string) {
    super(message);
    this.name = 'DriverError';
    this.code = code;
    this.method = method;
  }
}

export interface Driver {
  call<M extends DriverMethodName>(method: M, params: Params<M>, opts?: { timeoutMs?: number }): Promise<Result<M>>;
  on<E extends keyof DriverEvents>(event: E, handler: (data: DriverEvents[E]) => void): () => void;
  onDisconnect(handler: (reason: string) => void): () => void;
  readonly connected: boolean;
  close(): void;
}

/** Per-method default timeouts; AX calls are bounded by the driver's own 250 ms messaging timeout per app. */
const DEFAULT_TIMEOUTS: Partial<Record<DriverMethodName, number>> = {
  'apps.open': 15_000,
  'screen.settle': 6_000,
  'screen.capture': 8_000,
  'ax.find': 6_000,
  'ax.snapshot': 6_000,
  'script.run': 30_000,
  'permissions.request': 30_000,
};

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export interface ProcessDriverOptions {
  /** Executable: wayward-bridge or WaywardDriver. */
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
}

export class ProcessDriver implements Driver {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private events = new EventEmitter();
  private opts: ProcessDriverOptions;
  private closed = false;
  connected = false;

  constructor(opts: ProcessDriverOptions) {
    this.opts = opts;
    this.events.setMaxListeners(100);
  }

  /** Spawns the process and performs the hello handshake. */
  async connect(): Promise<Result<'hello'>> {
    const { command, args = [], env } = this.opts;
    const child = spawn(command, args, { env: env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => this.onLine(line));
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.opts.log?.('debug', `driver stderr: ${text.slice(0, 500)}`);
    });
    child.on('exit', (code, signal) => this.onExit(`exited (${signal ?? code})`));
    child.on('error', (error) => this.onExit(error.message));
    child.stdin.on('error', () => undefined);
    this.connected = true;
    try {
      return await this.call('hello', { client: 'wayward-core', protocol: DRIVER_PROTOCOL_VERSION }, { timeoutMs: 5000 });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      this.opts.log?.('warn', `driver sent non-JSON: ${line.slice(0, 200)}`);
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new DriverError(message.error.code ?? 'failed', message.error.message ?? 'driver error', pending.method));
      else pending.resolve(message.result);
    } else if (typeof message.event === 'string') {
      if (message.event === 'bridge.error') {
        this.opts.log?.('error', `bridge: ${message.data?.message ?? 'unknown error'}`);
        this.events.emit('bridge.error', message.data);
        return;
      }
      this.events.emit(message.event, message.data);
    }
  }

  private onExit(reason: string): void {
    if (!this.connected) return;
    this.connected = false;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new DriverError('disconnected', `driver ${reason}`, pending.method));
      this.pending.delete(id);
    }
    this.events.emit('__disconnect', reason);
  }

  call<M extends DriverMethodName>(method: M, params: Params<M>, opts: { timeoutMs?: number } = {}): Promise<Result<M>> {
    if (!this.connected || !this.child) return Promise.reject(new DriverError('disconnected', 'driver not connected', method));
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUTS[method] ?? 4000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DriverError('timeout', `${method} timed out after ${timeoutMs} ms`, method));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, method });
      this.child!.stdin.write(`${JSON.stringify({ id, method, params: params ?? {} })}\n`);
    });
  }

  on<E extends keyof DriverEvents>(event: E, handler: (data: DriverEvents[E]) => void): () => void {
    this.events.on(event, handler);
    return () => this.events.off(event, handler);
  }

  onDisconnect(handler: (reason: string) => void): () => void {
    this.events.on('__disconnect', handler);
    return () => this.events.off('__disconnect', handler);
  }

  close(): void {
    this.closed = true;
    try {
      this.child?.stdin.end();
    } catch {
      // already gone
    }
    const child = this.child;
    if (child) setTimeout(() => child.kill('SIGTERM'), 500).unref();
    this.onExit('closed');
  }

  get isClosed(): boolean {
    return this.closed;
  }
}
