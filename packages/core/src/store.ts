// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Local persistence: settings, the audit log (encrypted at rest with a key in
 * the user's Keychain, PLAN §5.11), and long-term memory (§5.8).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SETTINGS, languageInfo, type Settings } from '@wayward/protocol';
import type { AuditEntry } from './agent/session.ts';

function writeAtomic(file: string, data: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, file);
}

// ── Settings ────────────────────────────────────────────────────────────────

export class SettingsStore {
  private file: string;
  private value: Settings;
  private listeners: ((s: Settings) => void)[] = [];

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'settings.json');
    let stored: Partial<Settings> = {};
    try {
      stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      // first run or unreadable: defaults
    }
    // Set up before Wayward spoke other languages: it has been listening in
    // English, so keep that rather than switch (and download) on update.
    if (stored.onboarded === true && stored.language === undefined) stored.language = 'en';
    this.value = sanitize({ ...DEFAULT_SETTINGS, ...stored });
  }

  get(): Settings {
    return this.value;
  }

  set(patch: Partial<Settings>): Settings {
    this.value = sanitize({ ...this.value, ...patch });
    writeAtomic(this.file, `${JSON.stringify(this.value, null, 2)}\n`);
    for (const l of this.listeners) l(this.value);
    return this.value;
  }

  onChange(listener: (s: Settings) => void): void {
    this.listeners.push(listener);
  }
}

/** One to three words of letters, at most 32 characters; "Wayward" otherwise. */
export function cleanWakeWord(raw: unknown): string {
  const words = String(raw ?? '')
    .replace(/[^\p{L}\p{N}' -]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3);
  const text = words.join(' ').slice(0, 32).trim();
  return /\p{L}{2,}/u.test(text) ? text : 'Wayward';
}

function sanitize(s: Settings): Settings {
  const autonomy = ['ask', 'auto', 'full'].includes(s.autonomy) ? s.autonomy : 'auto';
  const speed = ['deliberate', 'balanced', 'fast'].includes(s.speed) ? s.speed : 'balanced';
  return {
    ...s,
    autonomy,
    speed,
    denyApps: Array.isArray(s.denyApps) ? s.denyApps.filter((x) => typeof x === 'string') : [],
    allowedUrlSchemes: Array.isArray(s.allowedUrlSchemes)
      ? s.allowedUrlSchemes.map((x) => String(x).toLowerCase().replace(/:.*$/, '')).filter((x) => /^[a-z][a-z0-9+.-]*$/.test(x) && !['javascript', 'file', 'data', 'vbscript'].includes(x))
      : [],
    auditRetentionDays: Math.min(365, Math.max(1, Number(s.auditRetentionDays) || 30)),
    alwaysListening: typeof s.alwaysListening === 'boolean' ? s.alwaysListening : true,
    wakeWord: cleanWakeWord(s.wakeWord),
    language: s.language === 'auto' || languageInfo(s.language) ? s.language : 'auto',
  };
}

// ── Audit log ───────────────────────────────────────────────────────────────

const KEYCHAIN_SERVICE = 'com.wayward.audit';

function keychainKey(fallbackFile: string): Buffer {
  try {
    const hex = execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', 'wayward', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    // not created yet
  }
  const key = crypto.randomBytes(32);
  try {
    execFileSync('/usr/bin/security', ['add-generic-password', '-s', KEYCHAIN_SERVICE, '-a', 'wayward', '-l', 'Wayward audit log key', '-w', key.toString('hex'), '-U'], { stdio: 'ignore', timeout: 5000 });
    return key;
  } catch {
    // Keychain unavailable (headless CI): fall back to a 0600 key file.
    try {
      return Buffer.from(fs.readFileSync(fallbackFile, 'utf8').trim(), 'hex');
    } catch {
      writeAtomic(fallbackFile, key.toString('hex'));
      return key;
    }
  }
}

export class AuditLog {
  private dir: string;
  private key: Buffer | null = null;
  private retentionDays: () => number;

  constructor(dataDir: string, retentionDays: () => number) {
    this.dir = path.join(dataDir, 'audit');
    this.retentionDays = retentionDays;
  }

  private getKey(): Buffer {
    this.key ??= keychainKey(path.join(this.dir, '.key'));
    return this.key;
  }

  append(entry: AuditEntry): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', this.getKey(), iv);
      const ct = Buffer.concat([cipher.update(JSON.stringify(entry), 'utf8'), cipher.final()]);
      const line = Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
      fs.appendFileSync(path.join(this.dir, `${entry.at.slice(0, 10)}.log`), `${line}\n`, { mode: 0o600 });
    } catch {
      // The audit log must never break a task; failures surface in diagnostics.
    }
  }

  read(day: string): AuditEntry[] {
    const file = path.join(this.dir, `${day}.log`);
    if (!fs.existsSync(file)) return [];
    const key = this.getKey();
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const buf = Buffer.from(line, 'base64');
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
          decipher.setAuthTag(buf.subarray(12, 28));
          return [JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8')) as AuditEntry];
        } catch {
          return [];
        }
      });
  }

  purge(now = new Date()): number {
    let removed = 0;
    const cutoff = new Date(now.getTime() - this.retentionDays() * 86_400_000).toISOString().slice(0, 10);
    try {
      for (const f of fs.readdirSync(this.dir)) {
        if (/^\d{4}-\d{2}-\d{2}\.log$/.test(f) && f.slice(0, 10) < cutoff) {
          fs.rmSync(path.join(this.dir, f));
          removed += 1;
        }
      }
    } catch {
      // no audit dir yet
    }
    return removed;
  }
}

// ── Memory ──────────────────────────────────────────────────────────────────

export interface MemoryFact {
  text: string;
  added: string;
  uses: number;
}

/** Long-term memory: small facts about the user, inserted once per task (≤ 300 tokens). */
export class MemoryStore {
  private file: string;
  private facts: MemoryFact[] = [];

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'memory.json');
    try {
      this.facts = JSON.parse(fs.readFileSync(this.file, 'utf8')).facts ?? [];
    } catch {
      this.facts = [];
    }
  }

  list(): MemoryFact[] {
    return [...this.facts];
  }

  add(text: string): void {
    const clean = text.trim().slice(0, 240);
    if (!clean || this.facts.some((f) => f.text.toLowerCase() === clean.toLowerCase())) return;
    this.facts.push({ text: clean, added: new Date().toISOString(), uses: 0 });
    this.save();
  }

  remove(index: number): void {
    this.facts.splice(index, 1);
    this.save();
  }

  /** Facts most relevant to the request, by word overlap then recency, within ~300 tokens. */
  snippet(request: string, maxChars = 1000): string | null {
    if (!this.facts.length) return null;
    const words = new Set(request.toLowerCase().match(/\p{L}{3,}/gu) ?? []);
    const scored = this.facts.map((f, i) => ({
      f,
      score: (f.text.toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => words.has(w)).length * 10 + i / this.facts.length,
    }));
    scored.sort((a, b) => b.score - a.score);
    const out: string[] = [];
    let len = 0;
    for (const { f } of scored) {
      if (len + f.text.length + 3 > maxChars) break;
      out.push(`- ${f.text}`);
      len += f.text.length + 3;
    }
    return out.join('\n') || null;
  }

  private save(): void {
    writeAtomic(this.file, `${JSON.stringify({ facts: this.facts }, null, 2)}\n`);
  }
}
