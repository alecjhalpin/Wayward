/**
 * Resumable, disk-space-checked downloads (PLAN §5.7). Writes to `<dest>.part`
 * with HTTP Range resume, verifies sha256 when given, then renames into place.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface DownloadOptions {
  url: string;
  dest: string;
  sha256?: string;
  minFreeBytes?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number | null) => void;
  /** Called when the bytes are in and the checksum is being checked. */
  onVerify?: () => void;
}

export function freeBytes(dir: string): number {
  const stat = fs.statfsSync(dir);
  return Number(stat.bavail) * Number(stat.bsize);
}

export async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function download(opts: DownloadOptions): Promise<void> {
  fs.mkdirSync(path.dirname(opts.dest), { recursive: true });
  if (opts.minFreeBytes && freeBytes(path.dirname(opts.dest)) < opts.minFreeBytes) {
    throw new Error(`not enough free disk space: need ${(opts.minFreeBytes / 2 ** 30).toFixed(1)} GB`);
  }
  const part = `${opts.dest}.part`;
  let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await fetch(opts.url, { headers: have ? { range: `bytes=${have}-` } : {}, signal: opts.signal, redirect: 'follow' });
      if (res.status === 416) break; // already complete
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      if (have && res.status !== 206) have = 0; // server ignored Range
      const length = Number(res.headers.get('content-length') ?? 0);
      const total = length ? have + length : null;
      const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
      let last = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
        have += chunk.length;
        if (Date.now() - last > 250) {
          last = Date.now();
          opts.onProgress?.(have, total);
        }
      }
      await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
      opts.onProgress?.(have, total);
      if (total && have < total) throw new Error('connection closed early');
      break;
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      if (attempt === 5) throw error;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    }
  }
  if (opts.sha256) {
    opts.onVerify?.();
    const actual = await sha256File(part);
    if (actual !== opts.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error(`checksum mismatch for ${path.basename(opts.dest)}`);
    }
  }
  fs.renameSync(part, opts.dest);
}

export interface RemoteFile {
  size: number | null;
  sha256: string | null;
}

/**
 * Size and sha256 of a Hugging Face file without downloading it: the resolve
 * URL answers HEAD with X-Linked-Size and X-Linked-Etag (the LFS sha256).
 * Null when the host can't be reached.
 */
export async function remoteFileInfo(url: string, signal?: AbortSignal): Promise<RemoteFile | null> {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: signal ?? AbortSignal.timeout(15_000) });
    if (res.status >= 400) return null;
    const size = Number(res.headers.get('x-linked-size') ?? (res.ok ? res.headers.get('content-length') : null) ?? Number.NaN);
    const etag = (res.headers.get('x-linked-etag') ?? '').replace(/^W\//, '').replaceAll('"', '').toLowerCase();
    return { size: Number.isFinite(size) && size > 0 ? size : null, sha256: /^[0-9a-f]{64}$/.test(etag) ? etag : null };
  } catch {
    return null;
  }
}

/** Whether `file` starts with the GGUF magic. */
export function isGguf(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4);
      return fs.readSync(fd, buf, 0, 4, 0) === 4 && buf.toString('latin1') === 'GGUF';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}
