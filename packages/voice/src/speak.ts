// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Speech output through the macOS system voice (`/usr/bin/say`).
 *
 * The default TTS on every tier: Kokoro's phonemizer is GPL (docs/PLAN.md §4).
 * Text goes to `say` as an argument after `--`, never through a shell, so no
 * text can be read as an option or a command. Calls queue: each `speak`
 * resolves when its own text has been spoken (or was stopped). `stop` kills
 * what is speaking and drops the queue.
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

export const SAY_PATH = '/usr/bin/say';
/** `say` takes the whole text as one argument; very long text is cut at a word. */
const MAX_TEXT_CHARS = 20_000;

export interface SpeakerOptions {
  sayPath?: string;
  /** Arguments before `say`'s own (Windows: ["--say"] with wayward-driver.exe as sayPath). */
  sayPrefix?: string[];
  /** `say -v` voice name; the system default when omitted. */
  voice?: string;
  /** `say -r` words per minute. */
  rate?: number;
  /**
   * The language spoken (BCP 47, "de"). Without a `voice`, macOS speaks it
   * with an installed voice for that language (`voiceForLanguage`), Windows
   * with a SAPI voice for it (`-l`). English keeps the system default voice.
   */
  language?: string;
  /** Lists macOS voices (`say -v ?`); a test hook. */
  listVoices?: () => Promise<string>;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

interface Job {
  text: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** Prepare text for `say`: drop control characters, collapse space, bound length. */
export function textForSay(text: string): string {
  let clean = String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length > MAX_TEXT_CHARS) {
    const cut = clean.lastIndexOf(' ', MAX_TEXT_CHARS);
    clean = clean.slice(0, cut > 0 ? cut : MAX_TEXT_CHARS);
  }
  return clean;
}

/** macOS locales for a language code, best first ("yue" is Hong Kong Chinese, "zh" Mainland, then Taiwan). */
const MAC_LOCALES: Record<string, string[]> = { zh: ['zh_CN', 'zh_TW'], yue: ['zh_HK'], fil: ['fil_PH'], pt: ['pt_BR', 'pt_PT'], es: ['es_ES', 'es_MX'], fr: ['fr_FR', 'fr_CA'], en: ['en_US'] };

/**
 * The best `say -v ?` voice for a language: one whose locale matches,
 * an Enhanced or Premium one first, else the first listed. Null when none is
 * installed (the system voice then reads it as best it can).
 * Each line is "Name (Variant)   xx_YY    # sample".
 */
export function voiceForLanguage(listing: string, code: string): string | null {
  const primary = code.toLowerCase().split(/[-_]/)[0];
  const wanted = MAC_LOCALES[primary] ?? [];
  const voices = listing
    .split('\n')
    .map((line) => /^(.+?)\s{2,}([a-z]{2,3}_[A-Za-z0-9]+)\s*(#.*)?$/.exec(line.trimEnd()))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ name: m[1].trim(), locale: m[2] }));
  const matches = voices.filter((v) => (wanted.length ? wanted.includes(v.locale) : v.locale.split('_')[0].toLowerCase() === primary));
  if (!matches.length) return null;
  const rank = (v: { name: string; locale: string }) => (wanted.length ? wanted.indexOf(v.locale) * 10 : 0) + (/premium/i.test(v.name) ? 0 : /enhanced/i.test(v.name) ? 1 : 2);
  return [...matches].sort((a, b) => rank(a) - rank(b))[0].name;
}

/** Arguments for `say`: options first, then `--` and the text. */
export function sayArgs(text: string, options: { voice?: string; rate?: number; language?: string } = {}): string[] {
  const args: string[] = [];
  if (options.voice) args.push('-v', options.voice);
  else if (options.language) args.push('-l', options.language);
  if (options.rate && Number.isFinite(options.rate)) args.push('-r', String(Math.round(options.rate)));
  args.push('--', text);
  return args;
}

export class SystemSpeaker {
  readonly sayPath: string;
  readonly sayPrefix: string[];
  voice: string | undefined;
  rate: number | undefined;
  private language: string | undefined;
  /** A voice picked for the language (macOS), or null when none is installed; undefined until looked up. */
  private languageVoice: string | null | undefined;
  private readonly listVoices: () => Promise<string>;
  private readonly spawnProcess: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  private readonly queue: Job[] = [];
  private current: { job: Job; child: ChildProcess; stopped: boolean } | null = null;

  constructor(options: SpeakerOptions = {}) {
    this.sayPath = options.sayPath ?? SAY_PATH;
    this.sayPrefix = options.sayPrefix ?? [];
    this.voice = options.voice;
    this.rate = options.rate;
    this.spawnProcess = options.spawn ?? spawn;
    this.listVoices =
      options.listVoices ??
      (() => new Promise((resolve) => execFile(this.sayPath, ['-v', '?'], { timeout: 5000, maxBuffer: 1 << 20 }, (error, stdout) => resolve(error ? '' : String(stdout)))));
    this.setLanguage(options.language);
  }

  /** Speak in this language from now on (English, or undefined: the system voice). */
  setLanguage(code: string | undefined): void {
    const lang = code && !/^en\b/i.test(code) ? code : undefined;
    if (lang === this.language) return;
    this.language = lang;
    this.languageVoice = undefined;
  }

  /** macOS: the voice for the language, looked up once. Windows: the driver picks one (`-l`). */
  private async voiceFor(): Promise<{ voice?: string; language?: string }> {
    if (this.voice) return { voice: this.voice };
    if (!this.language) return {};
    if (this.sayPath !== SAY_PATH) return { language: this.language };
    if (this.languageVoice === undefined) {
      const language = this.language;
      const listing = await this.listVoices().catch(() => '');
      if (language === this.language) this.languageVoice = voiceForLanguage(listing, language);
    }
    return this.languageVoice ? { voice: this.languageVoice } : {};
  }

  get speaking(): boolean {
    return this.current !== null;
  }

  speak(text: string): Promise<void> {
    const clean = textForSay(text);
    if (!/[\p{L}\p{N}]/u.test(clean)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ text: clean, resolve, reject });
      this.next();
    });
  }

  /** Stop speaking now; every queued and current `speak` resolves. */
  stop(): void {
    for (const job of this.queue.splice(0)) job.resolve();
    const current = this.current;
    if (current && !current.stopped) {
      current.stopped = true;
      try {
        current.child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
  }

  private picking = false;

  private next(): void {
    if (this.current || this.picking || !this.queue.length) return;
    if (this.language && !this.voice && this.sayPath === SAY_PATH && this.languageVoice === undefined) {
      // Look the language's voice up first (once), then speak.
      this.picking = true;
      void this.voiceFor().finally(() => {
        this.picking = false;
        this.next();
      });
      return;
    }
    const job = this.queue.shift();
    if (!job) return;
    const pick = this.voice ? { voice: this.voice } : !this.language ? {} : this.sayPath !== SAY_PATH ? { language: this.language } : this.languageVoice ? { voice: this.languageVoice } : {};
    let child: ChildProcess;
    try {
      child = this.spawnProcess(this.sayPath, [...this.sayPrefix, ...sayArgs(job.text, { ...pick, rate: this.rate })], {
        stdio: ['ignore', 'ignore', 'pipe'],
        shell: false,
      });
    } catch (error) {
      job.reject(error instanceof Error ? error : new Error(String(error)));
      this.next();
      return;
    }
    const current = { job, child, stopped: false };
    this.current = current;
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString();
    });
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      if (this.current === current) this.current = null;
      if (error && !current.stopped) job.reject(error);
      else job.resolve();
      this.next();
    };
    child.once('error', (error) => finish(error));
    child.once('close', (code, signal) => {
      if (code === 0 || current.stopped) finish(null);
      else finish(new Error(`say exited with ${signal ?? `code ${code}`}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  }
}
