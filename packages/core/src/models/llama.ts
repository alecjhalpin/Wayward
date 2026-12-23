/**
 * One llama-server process per resident model, bound to 127.0.0.1 with a
 * per-boot API key (PLAN §5.7). Slot KV is persisted to disk so a cold start
 * restores the cached system prefix instead of re-prefilling it.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ChatEndpoint } from './chat.ts';

export interface LlamaServerOptions {
  binary: string;
  model: string;
  mmproj?: string | null;
  ctx: number;
  kvType?: string;
  maxImageTokens?: number;
  /**
   * Let llama.cpp fit the model to free GPU memory, leaving this much free (MiB):
   * it keeps the shared weights on the GPU and moves expert layers to RAM as needed.
   * Unset: every layer on the GPU (Apple Silicon's unified memory).
   */
  fitTargetMiB?: number;
  slotDir: string;
  logFile: string;
  alias: string;
  /**
   * Folder where the running server's pid is kept (see reapStaleServers). A server
   * left behind when the core died is stopped on the next start, so the model's
   * memory is never held twice.
   */
  pidDir?: string;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** llama-server quit while loading the model: usually a model this build cannot run. */
export class LoadExitError extends Error {
  override name = 'LoadExitError';
}

/**
 * The line of this run's llama-server log that says why loading failed: the
 * last line that mentions an error, else the last non-empty line.
 */
export function loadFailureReason(logFile: string, from = 0): string | null {
  let text: string;
  try {
    const fd = fs.openSync(logFile, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(from, size - 16_384);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.findLast((l) => /error|failed|unknown model architecture|unsupported/i.test(l)) ?? lines.at(-1);
  return line ? line.slice(0, 300) : null;
}

/** The command line of a running process, or null if there is none with that pid. */
function commandLine(pid: number): string | null {
  if (process.platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const line = (r.stdout ?? '').split('\n').find((l) => l.includes(`"${pid}"`));
    return line ?? null;
  }
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Stops every llama-server recorded in `pidDir` whose owner is gone: one a core
 * left behind when it died without stopping it (a crash, a force quit). Each
 * process that starts a server keeps its own file, `<owner pid>.pid`, holding
 * the server's pid, so the app and the CLI running side by side never stop each
 * other's server. A pid that is no longer llama-server is left alone (pids get
 * reused). Returns the pids it stopped.
 */
export function reapStaleServers(pidDir: string, log?: LlamaServerOptions['log']): number[] {
  let names: string[];
  try {
    names = fs.readdirSync(pidDir).filter((n) => /^\d+\.pid$/.test(n));
  } catch {
    return [];
  }
  const stopped: number[] = [];
  for (const name of names) {
    const owner = Number.parseInt(name, 10);
    if (owner !== process.pid && alive(owner)) continue;
    const file = path.join(pidDir, name);
    let pid: number;
    try {
      pid = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
    } catch {
      continue;
    }
    fs.rmSync(file, { force: true });
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const cmd = commandLine(pid);
    if (!cmd || !/llama-server/i.test(cmd)) continue;
    log?.('warn', `stopping llama-server ${pid} left over from an earlier run`);
    try {
      process.kill(pid, 'SIGKILL');
      stopped.push(pid);
    } catch {
      // already gone
    }
  }
  return stopped;
}

export class LlamaServer {
  opts: LlamaServerOptions;
  private child: ChildProcess | null = null;
  private port = 0;
  private key = crypto.randomBytes(24).toString('hex');
  private exitHandlers: ((code: number | null) => void)[] = [];
  startedAt = 0;
  loadMs = 0;

  constructor(opts: LlamaServerOptions) {
    this.opts = opts;
  }

  get running(): boolean {
    return !!this.child && this.child.exitCode === null && !this.child.killed;
  }

  get endpoint(): ChatEndpoint {
    return { url: `http://127.0.0.1:${this.port}`, apiKey: this.key, model: this.opts.alias, llamaExtensions: true };
  }

  get vision(): boolean {
    return !!this.opts.mmproj;
  }

  onExit(handler: (code: number | null) => void): void {
    this.exitHandlers.push(handler);
  }

  args(): string[] {
    const o = this.opts;
    const a = [
      '-m', o.model,
      '--alias', o.alias,
      '-c', String(o.ctx),
      ...(o.fitTargetMiB ? ['--fit', 'on', '--fit-target', String(o.fitTargetMiB), '-b', '2048', '-ub', '2048'] : ['-ngl', '999']),
      '-fa', 'on',
      '-np', '1',
      '--host', '127.0.0.1',
      '--port', String(this.port),
      '--api-key', this.key,
      '--jinja',
      '--no-ui',
      '--reasoning-format', 'deepseek',
      '--slot-save-path', o.slotDir,
      '--metrics',
    ];
    if (o.kvType) a.push('-ctk', o.kvType, '-ctv', o.kvType);
    if (o.mmproj) {
      a.push('--mmproj', o.mmproj);
      if (o.maxImageTokens) a.push('--image-max-tokens', String(o.maxImageTokens));
    }
    return a;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.running) return;
    fs.mkdirSync(this.opts.slotDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.opts.logFile), { recursive: true });
    if (this.opts.pidDir) {
      reapStaleServers(this.opts.pidDir, this.opts.log);
      fs.mkdirSync(this.opts.pidDir, { recursive: true });
    }
    this.port = await freePort();
    const out = fs.openSync(this.opts.logFile, 'a');
    const logStart = fs.fstatSync(out).size;
    const started = performance.now();
    this.startedAt = Date.now();
    const child = spawn(this.opts.binary, this.args(), {
      cwd: path.dirname(this.opts.binary),
      env: { ...process.env, DYLD_LIBRARY_PATH: path.dirname(this.opts.binary) },
      stdio: ['ignore', out, out],
      // llama-server.exe is a console program: without this Windows opens an empty console window for it.
      windowsHide: true,
    });
    fs.closeSync(out);
    this.child = child;
    const pidFile = this.opts.pidDir ? path.join(this.opts.pidDir, `${process.pid}.pid`) : null;
    if (pidFile && child.pid) fs.writeFileSync(pidFile, String(child.pid));
    child.on('exit', (code) => {
      this.child = null;
      if (pidFile) {
        try {
          if (fs.readFileSync(pidFile, 'utf8') === String(child.pid)) fs.rmSync(pidFile, { force: true });
        } catch {
          // already gone
        }
      }
      for (const h of this.exitHandlers) h(code);
    });
    this.opts.log?.('info', `llama-server ${this.opts.alias} starting on :${this.port} (${path.basename(this.opts.model)})`);
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        this.stop();
        throw new Error('model load cancelled');
      }
      if (!this.running) {
        const reason = loadFailureReason(this.opts.logFile, logStart);
        throw new LoadExitError(`llama-server exited during load${reason ? `: ${reason}` : ''} (log: ${this.opts.logFile})`);
      }
      try {
        const res = await fetch(`${this.endpoint.url}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          this.loadMs = performance.now() - started;
          this.opts.log?.('info', `llama-server ${this.opts.alias} ready in ${Math.round(this.loadMs)} ms`);
          return;
        }
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    this.stop();
    throw new Error('llama-server did not become healthy in 240 s');
  }

  /** Saves slot 0's KV cache (the cached prefix) under `name`. */
  async saveSlot(name: string): Promise<boolean> {
    return this.slotAction('save', name);
  }

  async restoreSlot(name: string): Promise<boolean> {
    if (!fs.existsSync(path.join(this.opts.slotDir, name))) return false;
    return this.slotAction('restore', name);
  }

  private async slotAction(action: 'save' | 'restore', filename: string): Promise<boolean> {
    if (!this.running) return false;
    try {
      const res = await fetch(`${this.endpoint.url}/slots/0?action=${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key}` },
        body: JSON.stringify({ filename }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) this.opts.log?.('debug', `slot ${action} ${filename}: ${res.status} ${(await res.text()).slice(0, 200)}`);
      return res.ok;
    } catch (error) {
      this.opts.log?.('debug', `slot ${action} failed: ${(error as Error).message}`);
      return false;
    }
  }

  stop(): void {
    const child = this.child;
    if (!child) return;
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 3000).unref();
  }
}
