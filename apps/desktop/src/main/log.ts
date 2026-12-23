// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * App log at ~/Library/Logs/Wayward/app.log (Windows: %LOCALAPPDATA%\Wayward\Logs,
 * non-roaming; main.ts points app.getPath('logs') there too), rotated at 5 MB
 * (app.1.log … app.3.log). Synchronous appends: the volume is low and a crash
 * must not lose the last lines.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 3;

export const LOG_DIR =
  process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Wayward', 'Logs')
    : path.join(os.homedir(), 'Library', 'Logs', 'Wayward');
export const LOG_PATH = path.join(LOG_DIR, 'app.log');

let size = -1;
let echo = !!process.env.WAYWARD_LOG_STDERR || !process.env.WAYWARD_PACKAGED;

function ensure(): void {
  if (size >= 0) return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    size = fs.existsSync(LOG_PATH) ? fs.statSync(LOG_PATH).size : 0;
  } catch {
    size = 0;
  }
}

function rotate(): void {
  try {
    for (let i = KEEP - 1; i >= 1; i--) {
      const from = path.join(LOG_DIR, `app.${i}.log`);
      if (fs.existsSync(from)) fs.renameSync(from, path.join(LOG_DIR, `app.${i + 1}.log`));
    }
    fs.renameSync(LOG_PATH, path.join(LOG_DIR, 'app.1.log'));
  } catch {
    /* best effort */
  }
  size = 0;
}

export function setLogEcho(on: boolean): void {
  echo = on;
}

export function log(level: LogLevel, scope: string, message: string, extra?: unknown): void {
  ensure();
  let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}`;
  if (extra !== undefined) {
    let tail: string;
    if (extra instanceof Error) tail = extra.stack ?? extra.message;
    else {
      try {
        tail = JSON.stringify(extra);
      } catch {
        tail = String(extra);
      }
    }
    line += ` ${tail}`;
  }
  line += '\n';
  if (echo) process.stderr.write(line);
  try {
    if (size + line.length > MAX_BYTES) rotate();
    fs.appendFileSync(LOG_PATH, line);
    size += Buffer.byteLength(line);
  } catch {
    /* disk full or permissions: keep running */
  }
}

export function scoped(scope: string) {
  return {
    debug: (m: string, e?: unknown) => log('debug', scope, m, e),
    info: (m: string, e?: unknown) => log('info', scope, m, e),
    warn: (m: string, e?: unknown) => log('warn', scope, m, e),
    error: (m: string, e?: unknown) => log('error', scope, m, e),
  };
}

/** The last `bytes` of the log, for "Copy diagnostics". */
export function tailLog(bytes = 64 * 1024): string {
  try {
    const st = fs.statSync(LOG_PATH);
    const fd = fs.openSync(LOG_PATH, 'r');
    const len = Math.min(bytes, st.size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch {
    return '';
  }
}
