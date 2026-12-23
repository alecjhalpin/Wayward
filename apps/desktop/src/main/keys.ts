// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * API keys for model providers (Settings › Models), encrypted with the OS
 * keystore through Electron's safeStorage (Keychain on macOS, DPAPI on
 * Windows) and kept in endpoint-keys.json. Keys never go to a renderer:
 * Settings sees only which key names are stored. Core gets them in memory
 * (`secrets.set`) after each start.
 */

import fs from 'node:fs';
import path from 'node:path';

import { validKeyRef } from '@wayward/protocol';

import { scoped } from './log.ts';
import { t } from '../shared/i18n.ts';

const log = scoped('keys');

/** What encrypts the keys: Electron's safeStorage in the app, a stand-in in tests. */
export interface Cipher {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

const MAX_KEY = 1000;

/** A pasted key, trimmed; null when it can't be one (empty, too long, spaces or control characters inside). */
export function cleanKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().replace(/^Bearer\s+/i, '');
  if (!key || key.length > MAX_KEY || /[\s\u0000-\u001f\u007f]/.test(key)) return null;
  return key;
}

export class KeyStore {
  private file: string;
  private cipher: Cipher;
  /** Name → base64 ciphertext, as stored. */
  private data: Record<string, string> = {};

  constructor(dir: string, cipher: Cipher) {
    this.file = path.join(dir, 'endpoint-keys.json');
    this.cipher = cipher;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (validKeyRef(k) && typeof v === 'string') this.data[k] = v;
      }
    } catch {
      // none stored yet
    }
  }

  /** Names of the stored keys. */
  names(): string[] {
    return Object.keys(this.data).sort();
  }

  has(ref: string): boolean {
    return ref in this.data;
  }

  /** Store a key (or remove it, with null). Returns false if it can't be stored safely. */
  set(ref: string, key: string | null): boolean {
    if (!validKeyRef(ref)) return false;
    if (key === null) {
      delete this.data[ref];
      return this.save();
    }
    if (!this.cipher.available()) {
      log.warn('no OS keystore: not storing the API key');
      return false;
    }
    try {
      this.data[ref] = this.cipher.encrypt(key).toString('base64');
    } catch (error) {
      log.warn('encrypting the API key failed', error);
      return false;
    }
    return this.save();
  }

  get(ref: string): string | undefined {
    const v = this.data[ref];
    if (!v) return undefined;
    try {
      return this.cipher.decrypt(Buffer.from(v, 'base64'));
    } catch (error) {
      log.warn(`could not decrypt the key ${ref}`, error);
      return undefined;
    }
  }

  /** Every stored key, decrypted (for core). */
  all(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const ref of Object.keys(this.data)) {
      const key = this.get(ref);
      if (key) out[ref] = key;
    }
    return out;
  }

  private save(): boolean {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return true;
    } catch (error) {
      log.warn('saving API keys failed', error);
      return false;
    }
  }
}

/**
 * The models an endpoint offers (GET {base}/models), sorted, or an error in
 * words. Only ever called when the user asks, for the address they entered.
 */
const NOT_CHAT = /(embed|decision|rerank|moderation|whisper|tts|transcribe)/i;

export async function listModels(url: string, apiKey: string | undefined, modelsUrl: string, timeoutMs = 15_000): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: t('Enter a full address starting with http:// or https://') };
  try {
    const res = await fetch(modelsUrl, {
      headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 || res.status === 403) return { ok: false, error: apiKey ? t('The provider didn’t accept this key.') : t('This provider needs an API key.') };
    if (!res.ok) return { ok: false, error: t('The provider answered {0}. You can still type a model name.', res.status) };
    const body = (await res.json()) as unknown;
    const rows = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown })?.data) ? (body as { data: unknown[] }).data : Array.isArray((body as { models?: unknown })?.models) ? (body as { models: unknown[] }).models : [];
    const ids = new Set<string>();
    for (const r of rows) {
      const id = typeof r === 'string' ? r : typeof (r as { id?: unknown })?.id === 'string' ? (r as { id: string }).id : typeof (r as { name?: unknown })?.name === 'string' ? (r as { name: string }).name : null;
      // Gemini lists "models/gemini-…"; its chat API takes the bare name.
      // Embedding, decision and speech models can't drive a task (OpenCode Go lists them with its chat models).
      if (id && id.length <= 200 && !NOT_CHAT.test(id)) ids.add(id.replace(/^models\//, ''));
    }
    if (ids.size === 0) return { ok: false, error: t('The provider listed no models. You can still type a model name.') };
    return { ok: true, models: [...ids].sort((a, b) => a.localeCompare(b)).slice(0, 2000) };
  } catch (error) {
    const e = error as Error;
    return { ok: false, error: e.name === 'TimeoutError' ? t('The provider didn’t answer in time.') : t('Couldn’t reach the provider ({0}).', e.message) };
  }
}
