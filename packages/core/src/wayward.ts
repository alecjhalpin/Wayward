// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * wayward-core's orchestrator: one instance per process. Owns the driver
 * connection, models, voice, settings, confirmations and the current task.
 * Wayward.app talks to it through service.ts; the CLI and MCP server use it
 * directly.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveLanguage, type LanguageInfo } from '@wayward/protocol';
import type {
  ConfirmRequest,
  CoreCommand,
  CoreEvent,
  CoreStatus,
  Permissions,
  ScriptInfo,
  Settings,
  SystemInfo,
  TierId,
} from '@wayward/protocol';
import { ProcessDriver, type Driver } from '@wayward/driver-client';
import { warmAppIndex } from './agent/apps.ts';
import { currentOS } from './platform.ts';
import { matchFastPath } from './agent/fastpath.ts';
import { Speculator } from './agent/speculate.ts';
import { newChatSession } from './models/chat.ts';
import { systemPrompt } from './agent/prompt.ts';
import { TaskSession, type SessionDeps, type TaskOutcome } from './agent/session.ts';
import { ModelManager } from './models/manager.ts';
import { adjustForMachine, detectTier, loadProfile, type Profile } from './models/profiles.ts';
import { AuditLog, MemoryStore, SettingsStore } from './store.ts';
import { VoiceListener, type CommandInfo, type ListenEventIn } from './voice/listener.ts';
import { continuation, controlWord, strayWord } from './voice/wake.ts';
import { compact, setSpokenLanguage, spoken, spokenLanguage, spokenWords } from './voice/lang.ts';
import { IRREVERSIBLE_WORDS, NOTABLE_WORDS } from './safety/lists.ts';
import { Voiceprint } from './voice/voiceprint.ts';

const run = promisify(execFile);

type Level = 'debug' | 'info' | 'warn' | 'error';

export interface WaywardOptions {
  dataDir: string;
  resourcesDir: string | null;
  bridgePath: string | null;
  appVersion: string;
  emit: (event: CoreEvent) => void;
  /** Tests inject a MockDriver. */
  driver?: Driver;
  /** Skip voice (CLI, tests). */
  voice?: boolean;
  /** Load the pilot at startup (desktop app) instead of on first use. */
  prewarm?: boolean;
  /** Register push-to-talk / stop hotkeys (only the desktop app should). */
  hotkeys?: boolean;
  /** Windows: wayward-driver.exe. Found next to the resources (packaged) or in the repo (development) when omitted. */
  driverPath?: string | null;
}

/** Windows: where wayward-driver.exe is, packaged or in a development checkout. */
export function findWindowsDriver(resourcesDir: string | null): string | null {
  const repoBuild = (root: string) => path.join(root, 'native', 'driver-windows', 'target', 'release', 'wayward-driver.exe');
  const candidates = [
    resourcesDir ? path.join(resourcesDir, 'driver', 'wayward-driver.exe') : '',
    // apps/desktop/dist/resources → repo root
    resourcesDir ? repoBuild(path.resolve(resourcesDir, '..', '..', '..', '..')) : '',
    // packages/core/src → repo root (CLI and MCP run from source)
    repoBuild(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')),
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/** Where core.log goes: ~/Library/Logs/Wayward on macOS, %LOCALAPPDATA%\Wayward\Logs on Windows. */
export function logDirFor(): string {
  if (currentOS() === 'win32') return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Wayward', 'Logs');
  return path.join(os.homedir(), 'Library/Logs/Wayward');
}

interface PendingConfirm {
  req: ConfirmRequest;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout | null;
  /** performance.now() when the card went up: spoken approval must start listening after it. */
  shownAt: number;
  /** Wayward asked out loud ("Send email to Dana. Shall I?"): a plain "yes" right after answers it. */
  asked: boolean;
  /** A countdown card: when it goes ahead (performance.now()), or the time left while held. */
  countdown: { endsAt: number; heldLeftMs: number | null } | null;
}

/** An unanswered card without a countdown, or one held under the pointer, is declined after this. */
const CONFIRM_TIMEOUT_MS = 120_000;
/** A held countdown that runs again keeps at least this long, so letting go never approves at once. */
const MIN_RESUME_MS = 1500;

interface VoiceEngineLike {
  warm(): Promise<void>;
  listen(opts: { onEvent: (e: ListenEventIn) => void; hotwords?: string[]; voiceprint?: { centroid: number[]; other: number; user: number } }): {
    accept(pcm: Int16Array): void;
    setPartials?(mode: 'all' | 'head' | 'tail'): void;
    stop(): Promise<string>;
    cancel(): void;
  };
  speak(text: string): Promise<void>;
  stopSpeaking(): void;
  setSpeakerModel?(path: string): void;
  /** Speak in this language's system voice from now on. */
  setLanguage?(code: string): void;
  dispose(): Promise<void>;
}

/**
 * The system's preferred languages: Wayward.app passes them (WAYWARD_LOCALES,
 * from Electron), else the process locale.
 */
export function systemLocales(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = (env.WAYWARD_LOCALES ?? '').split(',').map((l) => l.trim()).filter(Boolean);
  for (const v of [env.LC_ALL, env.LC_MESSAGES, env.LANG]) if (v && !/^(c|posix)(\.|$)/i.test(v)) out.push(v.split('.')[0]);
  try {
    out.push(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    // no ICU
  }
  return out;
}

const FALLBACK_SCRIPTS: ScriptInfo[] = [];
/** Speech that carries on a fast-path command ("…and open it") this soon after it finished is the rest of it. */
const CONTINUE_MS = 6000;

export class Wayward {
  readonly opts: WaywardOptions;
  readonly settings: SettingsStore;
  readonly audit: AuditLog;
  readonly memory: MemoryStore;
  driver: Driver | null = null;
  models: ModelManager | null = null;
  profile: Profile | null = null;
  system: SystemInfo | null = null;
  private driverState: CoreStatus['driver'] = 'connecting';
  private driverDetail: string | undefined;
  private permissions: Permissions | null = null;
  private scripts: ScriptInfo[] = FALLBACK_SCRIPTS;
  private task: TaskSession | null = null;
  private taskPromise: Promise<TaskOutcome> | null = null;
  private pending: PendingConfirm | null = null;
  private voice: VoiceEngineLike | null = null;
  private voiceState: CoreStatus['voice'] = 'absent';
  private listener: VoiceListener | null = null;
  /** Wayward's own voice is playing (until this performance.now()): the mic would hear it. */
  private speakingUntil = 0;
  /** The time a spoken command's first turn is built with, fixed when Wayward is addressed so speculation and the task agree. */
  private commandNow: Date | null = null;
  /** The last task, so a follow-up soon after can refer to it. */
  private lastTask: { request: string; ok: boolean; summary: string; endedAt: number; source: 'voice' | 'text' | 'mcp' | 'cli'; fastPath: boolean } | null = null;
  /** Where the running task came from: spoken tasks get spoken prompts. */
  private taskSource: 'voice' | 'text' | 'mcp' | 'cli' | null = null;
  /** The follow-up context fixed when the current spoken command began. */
  private commandPrev: string | null = null;
  /** Conversation id for the command being spoken: warming, speculation and its task share it. */
  private commandSession: string | null = null;
  /** Wayward.app decides what a spoken command runs (onboarding practice): see `voice.hold`. */
  private holdSpoken = false;
  /** A screen reader is running (Wayward.app says so): see `a11y.screenReader` in the protocol. */
  private screenReader = false;
  /** Endpoint API keys from Wayward.app, by name. Memory only. */
  private secrets = new Map<string, string>();
  private readonly shutdownCtl = new AbortController();
  private get shutdownSignal(): AbortSignal {
    return this.shutdownCtl.signal;
  }
  private speculator = new Speculator((level, message) => this.log(level, message));
  private specSeq = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = 1000;
  private logStream: fs.WriteStream | null = null;
  private shuttingDown = false;
  /** Biases recognition toward names on this Mac (sherpa-onnx hotwords, PLAN §5.5). */
  private hotwords = new Set<string>(['Wayward']);
  /** The user's voice, learned from their commands (voice match). */
  private voiceprint: Voiceprint;

  constructor(opts: WaywardOptions) {
    this.opts = opts;
    // A draft finished: start on the newest words, if they changed meanwhile.
    this.speculator.onSettled = () => {
      const next = this.draftPending;
      this.draftPending = null;
      if (next && this.listener?.state === 'addressed') this.speculateDraft(next);
    };
    fs.mkdirSync(opts.dataDir, { recursive: true });
    this.settings = new SettingsStore(opts.dataDir);
    this.audit = new AuditLog(opts.dataDir, () => this.settings.get().auditRetentionDays);
    this.memory = new MemoryStore(opts.dataDir);
    this.voiceprint = new Voiceprint({ file: path.join(opts.dataDir, 'voiceprint.json'), log: (m) => this.log('info', m) });
    const logDir = logDirFor();
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const file = path.join(logDir, 'core.log');
      if (fs.existsSync(file) && fs.statSync(file).size > 5 * 2 ** 20) fs.renameSync(file, `${file}.1`);
      this.logStream = fs.createWriteStream(file, { flags: 'a' });
    } catch {
      this.logStream = null;
    }
  }

  log = (level: Level, message: string): void => {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}`;
    this.logStream?.write(`${line}\n`);
    if (level !== 'debug' || process.env.WAYWARD_DEBUG) this.opts.emit({ type: 'log', level, message });
  };

  get protectedPaths(): string[] {
    const base = [this.opts.dataDir, 'Application Support/Wayward', 'Library/Logs/Wayward', 'Wayward.app/Contents', 'com.wayward.'];
    if (currentOS() !== 'win32') return base;
    // Windows: roaming and local data, logs and the per-user install (classify compares with / and \ alike).
    return [...base, 'AppData/Roaming/Wayward', 'AppData/Local/Wayward', 'Programs/Wayward', 'wayward-driver', logDirFor()];
  }

  // ── Startup ───────────────────────────────────────────────────────────────

  async init(): Promise<void> {
    this.audit.purge();
    void warmAppIndex().catch(() => undefined);
    await this.connectDriver();
    this.selectProfile();
    this.onLanguage();
    if (this.opts.voice !== false) void this.initVoice();
    this.opts.emit({ type: 'settings', settings: this.settings.get() });
    this.opts.emit({ type: 'ready', status: this.status() });
    let wakeWord = this.settings.get().wakeWord;
    this.settings.onChange((s) => {
      this.opts.emit({ type: 'settings', settings: s });
      if (s.wakeWord !== wakeWord) {
        wakeWord = s.wakeWord;
        this.log('info', `voice: now answering to “${s.wakeWord}”`);
        this.listener?.refreshName();
      }
      this.onLanguage();
      // Turning voice match off forgets the learned voice.
      if (s.voiceMatch === false && this.voiceprint.size) this.forgetVoice();
      this.selectProfile();
      void this.registerHotkeys();
    });
    if (this.opts.prewarm && this.models?.model) void this.prewarm();
  }

  private detectedTier: TierId | null = null;

  private selectProfile(): void {
    const memBytes = this.system?.memBytes ?? os.totalmem();
    const chip = this.system?.chip ?? os.cpus()[0]?.model ?? 'unknown';
    const detected = detectTier({ memBytes, chip, gpus: this.system?.gpus });
    const order: TierId[] = ['compact', 'standard', 'pro', 'max'];
    let override = this.settings.get().tierOverride;
    // A profile can be lowered, never raised past what this machine runs.
    if (override && detected.tier && order.indexOf(override) > order.indexOf(detected.tier)) {
      this.log('warn', `profile ${override} needs more memory than this ${currentOS() === 'win32' ? 'PC' : 'Mac'} has; using ${detected.tier}`);
      override = null;
    }
    this.detectedTier = detected.tier;
    const tier: TierId = override ?? detected.tier ?? 'compact';
    const profile = adjustForMachine(loadProfile(tier, this.profilesDir()), { memBytes, gpus: this.system?.gpus });
    if (this.profile?.id === profile.id && this.models) return;
    const switching = !!this.profile;
    this.profile = profile;
    if (this.models) this.models.setProfile(profile);
    else this.models = new ModelManager({ dataDir: this.opts.dataDir, resourcesDir: this.opts.resourcesDir, profile, memBytes, settings: () => this.settings.get(), secret: (ref) => this.secrets.get(ref), emit: this.opts.emit, log: this.log, userAgent: `Wayward/${this.opts.appVersion}` });
    this.log('info', `tier ${profile.label} (${detected.reason}${override ? `, overridden to ${override}` : ''}); pilot ${this.models.model ? this.models.model.spec.name : 'not on disk'}`);
    this.emitStatus();
    // The user picked this profile: get its model (download if needed) and warm it.
    if (switching) void this.models.prepare().then(() => this.prewarm()).catch((error) => this.log('warn', `profile switch: ${(error as Error).message}`));
  }

  private profilesDir(): string | undefined {
    if (process.env.WAYWARD_PROFILES_DIR) return process.env.WAYWARD_PROFILES_DIR;
    if (this.opts.resourcesDir && fs.existsSync(path.join(this.opts.resourcesDir, 'profiles'))) return path.join(this.opts.resourcesDir, 'profiles');
    return undefined;
  }

  async prewarm(): Promise<void> {
    if (!this.models) return;
    try {
      await this.models.prewarm(systemPrompt({ vision: this.models.vision, scripts: this.scripts }));
    } catch (error) {
      this.log('warn', `prewarm failed: ${(error as Error).message}`);
    }
    this.emitStatus();
  }

  // ── Driver ────────────────────────────────────────────────────────────────

  private async bridgeStatus(): Promise<string> {
    if (!this.opts.bridgePath) return 'missing';
    try {
      const { stdout } = await run(this.opts.bridgePath, ['status'], { timeout: 5000 });
      const parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '{}');
      return String(parsed.status ?? parsed.state ?? 'unknown');
    } catch (error) {
      const out = (error as { stdout?: string }).stdout ?? '';
      try {
        return String(JSON.parse(out.trim().split('\n').pop() ?? '{}').status ?? 'error');
      } catch {
        return 'error';
      }
    }
  }

  async connectDriver(): Promise<void> {
    if (this.opts.driver) {
      this.attachDriver(this.opts.driver);
      const hello = await this.opts.driver.call('hello', { client: 'wayward-core', protocol: 1 });
      this.onHello(hello);
      return;
    }
    const stdioDriver = process.env.WAYWARD_DRIVER_STDIO || (currentOS() === 'win32' ? (this.opts.driverPath ?? findWindowsDriver(this.opts.resourcesDir)) : null);
    let driver: ProcessDriver;
    if (currentOS() === 'win32' && !stdioDriver) {
      this.setDriverState('missing', 'wayward-driver.exe not found');
      return;
    }
    if (stdioDriver) {
      driver = new ProcessDriver({ command: stdioDriver, args: ['--stdio'], log: this.log });
    } else {
      if (!this.opts.bridgePath || !fs.existsSync(this.opts.bridgePath)) {
        this.setDriverState('missing', 'wayward-bridge not found');
        return;
      }
      const status = await this.bridgeStatus();
      if (status === 'notRegistered' || status === 'notFound') {
        this.setDriverState('not_registered', 'WaywardDriver is not installed yet');
        return;
      }
      if (status === 'requiresApproval') {
        this.setDriverState('not_registered', 'Allow WaywardDriver in System Settings › General › Login Items & Extensions');
        return;
      }
      driver = new ProcessDriver({ command: this.opts.bridgePath, log: this.log });
    }
    this.setDriverState('connecting');
    try {
      const hello = await driver.connect();
      this.attachDriver(driver);
      this.onHello(hello);
      this.reconnectDelay = 1000;
    } catch (error) {
      this.setDriverState('error', (error as Error).message);
      this.scheduleReconnect();
    }
  }

  private onHello(hello: { version: string; permissions: Permissions; system: SystemInfo }): void {
    this.permissions = hello.permissions;
    this.system = hello.system;
    this.setDriverState('connected', `WaywardDriver ${hello.version}`);
    void this.refreshHotwords();
    void this.driver!.call('script.list', {}).then((s) => {
      this.scripts = s;
    }).catch(() => undefined);
    void this.registerHotkeys();
  }

  private attachDriver(driver: Driver): void {
    this.driver = driver;
    driver.on('hotkey', (e) => this.onHotkey(e.id, e.phase));
    driver.on('appActivated', (app) => {
      if (app.name.length >= 3 && this.hotwords.size < 80) this.hotwords.add(app.name);
    });
    driver.on('permissions', (p) => {
      this.permissions = p;
      this.emitStatus();
    });
    driver.on('memoryPressure', (e) => {
      this.log('info', `memory pressure: ${e.level}`);
      this.models?.onMemoryPressure(e.level, !!this.task);
    });
    driver.on('session', (e) => {
      if (['locked', 'sleep', 'switchedOut'].includes(e.state) && this.task) {
        this.log('info', `session ${e.state}: cancelling the task`);
        this.task.stop();
      }
    });
    driver.onDisconnect((reason) => {
      if (this.driver !== driver) return;
      this.driver = null;
      this.task?.stop();
      if (this.shuttingDown) return;
      this.setDriverState('error', `disconnected: ${reason}`);
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.shuttingDown || this.opts.driver) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectDriver();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(30_000, this.reconnectDelay * 2);
  }

  private async registerHotkeys(attempt = 0): Promise<void> {
    if (!this.driver || this.opts.hotkeys === false) return;
    const s = this.settings.get();
    try {
      await this.driver.call('hotkeys.unregister', { id: 'ptt' }).catch(() => undefined);
      await this.driver.call('hotkeys.register', { id: 'ptt', combo: s.pushToTalk });
    } catch (error) {
      // Windows lets only one process hold a hotkey, and the app holds its fallback for
      // this one until it sees the driver connected: try again once it has let go.
      if (currentOS() === 'win32' && attempt < 5) {
        setTimeout(() => void this.registerHotkeys(attempt + 1), 1000);
        return;
      }
      this.log('warn', `push-to-talk hotkey ${s.pushToTalk}: ${(error as Error).message}`);
    }
  }

  private async setStopHotkey(on: boolean): Promise<void> {
    if (!this.driver || this.opts.hotkeys === false) return;
    try {
      if (on) await this.driver.call('hotkeys.register', { id: 'stop', combo: this.settings.get().stopHotkey });
      else await this.driver.call('hotkeys.unregister', { id: 'stop' });
    } catch (error) {
      this.log('debug', `stop hotkey: ${(error as Error).message}`);
    }
  }

  private setDriverState(state: CoreStatus['driver'], detail?: string): void {
    this.driverState = state;
    this.driverDetail = detail;
    this.log(state === 'error' ? 'warn' : 'info', `driver ${state}${detail ? `: ${detail}` : ''}`);
    this.emitStatus();
  }

  async installDriver(): Promise<void> {
    if (!this.opts.bridgePath) throw new Error('wayward-bridge not found');
    try {
      const { stdout } = await run(this.opts.bridgePath, ['register'], { timeout: 15_000 });
      this.log('info', `driver register: ${stdout.trim()}`);
    } catch (error) {
      this.log('warn', `driver register: ${(error as { stdout?: string }).stdout ?? (error as Error).message}`);
    }
    await this.connectDriver();
  }

  // ── Voice ─────────────────────────────────────────────────────────────────

  /** The language spoken to Wayward: the setting, or the system's language when it is "auto". */
  spokenLanguage(): LanguageInfo {
    return resolveLanguage(this.settings.get().language, systemLocales());
  }

  /** The engine's model folder and language hint, to tell whether a language change needs a new engine. */
  private voiceKey = '';

  /**
   * The speech models for the current language. A language whose model isn't
   * downloaded yet runs on the English model meanwhile, and its download starts.
   */
  private resolveVoice(mod: any): { models: any | null; key: string } {
    const lang = this.spokenLanguage();
    const model = mod.dictationModelFor?.(lang.speech);
    const resolved = mod.resolveVoiceModels({ dataDir: this.opts.dataDir, ...(model ? { model } : {}) });
    const found = resolved?.models ?? (resolved?.dictationDir ? resolved : null);
    if (resolved?.upgrade || (resolved?.status === 'missing' && resolved.missing?.includes('dictation'))) void this.installSpeechModel(mod, model);
    if (!found) return { models: null, key: '' };
    const asrLanguage = found.dictationKind === 'qwen3' ? lang.asr : undefined;
    const speakerPath: string | null = mod.resolveSpeakerModel?.(this.opts.dataDir) ?? null;
    const models = { ...found, ...(asrLanguage ? { asrLanguage } : {}), ...(speakerPath ? { speakerPath } : {}) };
    return { models, key: `${found.dictationDir}|${asrLanguage ?? ''}` };
  }

  private createVoice(mod: any, models: any): VoiceEngineLike {
    return mod.createVoiceEngine({ models, childEntry: process.env.WAYWARD_VOICE_CHILD || undefined, log: this.log, speech: this.speechOptions(), language: this.spokenLanguage().code }) as VoiceEngineLike;
  }

  private async initVoice(): Promise<void> {
    try {
      const mod: any = await import('@wayward/voice');
      if (!mod.resolveSpeakerModel?.(this.opts.dataDir) && mod.installSpeakerModel) void this.installVoiceMatch(mod);
      const { models, key } = this.resolveVoice(mod);
      if (!models) {
        this.voiceState = 'absent';
        this.log('warn', 'dictation model not found; voice is off until the download finishes');
        this.emitStatus();
        return;
      }
      this.voice = this.createVoice(mod, models);
      this.voiceKey = key;
      await this.voice.warm();
      this.voiceState = 'ready';
    } catch (error) {
      this.voiceState = 'error';
      this.log('error', `voice: ${(error as Error).message}`);
    }
    this.emitStatus();
  }

  private languageCode = '';

  /** The language changed (setting or system): switch words, voice and model. */
  private onLanguage(): void {
    const lang = this.spokenLanguage();
    if (lang.code === this.languageCode) return;
    const first = !this.languageCode;
    this.languageCode = lang.code;
    setSpokenLanguage(lang.code);
    this.voice?.setLanguage?.(lang.code);
    if (!first) {
      this.log('info', `voice: language is now ${lang.name}`);
      void this.reloadVoice();
    }
    this.emitStatus();
  }

  private reloading: Promise<void> | null = null;

  /** Use the current language's model: right away if it is on disk, else after its download. */
  private reloadVoice(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.opts.voice === false) return;
      try {
        const mod: any = await import('@wayward/voice');
        const { models, key } = this.resolveVoice(mod);
        if (!models || key === this.voiceKey) return;
        await this.swapVoice(mod, models, key);
      } catch (error) {
        this.log('warn', `voice: switching model: ${(error as Error).message}`);
      }
    };
    this.reloading = (this.reloading ?? Promise.resolve()).then(run, run);
    return this.reloading;
  }

  /** Replace the engine once Wayward is idle (not mid-task or mid-command). */
  private async swapVoice(mod: any, models: any, key: string): Promise<void> {
    const next = this.createVoice(mod, models);
    await next.warm();
    while (this.task || this.listener?.state === 'addressed') {
      if (this.shuttingDown) return void next.dispose();
      await new Promise((r) => setTimeout(r, 2000));
    }
    const old = this.voice;
    const wasAmbient = this.listener?.ambient ?? false;
    this.listener?.dispose();
    this.listener = null;
    this.voice = next;
    this.voiceKey = key;
    if (wasAmbient) this.ensureListener()?.startAmbient();
    this.voiceState = 'ready';
    this.emitStatus();
    this.log('info', `voice: now using ${models.dictationDir.split(/[\\/]/).pop()}`);
    await old?.dispose();
  }

  /** Windows has no `say`: the driver speaks (`wayward-driver.exe --say … -- text`). macOS: the defaults. */
  private speechOptions(): { sayPath: string; sayPrefix: string[] } | undefined {
    if (currentOS() !== 'win32') return undefined;
    const exe = process.env.WAYWARD_DRIVER_STDIO || this.opts.driverPath || findWindowsDriver(this.opts.resourcesDir);
    return exe ? { sayPath: exe, sayPrefix: ['--say'] } : undefined;
  }

  private audioFrames = 0;
  private speechInstalls = new Map<string, Promise<void>>();
  /** The speech model being downloaded, for Settings. */
  private voiceDownloading: string | null = null;
  private speakerInstall: Promise<void> | null = null;

  /** Download the speaker model for voice match (40 MB, a model download), then hand it to the engine. */
  private installVoiceMatch(mod: any): Promise<void> {
    this.speakerInstall ??= (async () => {
      try {
        const file: string = await mod.installSpeakerModel({ dataDir: this.opts.dataDir, signal: this.shutdownSignal });
        this.voice?.setSpeakerModel?.(file);
        this.log('info', 'voice: voice match model ready');
      } catch (error) {
        this.log('warn', `voice: voice match model download: ${(error as Error).message}`);
      } finally {
        this.speakerInstall = null;
      }
    })();
    return this.speakerInstall;
  }

  /**
   * Download a dictation model (a model download, the one network use besides
   * configured endpoints): the English 0.6B, or the current language's model.
   * Resumes across restarts. Once it is in, a fresh engine replaces the
   * fallback the next time Wayward is idle.
   */
  private installSpeechModel(mod: any, model?: any): Promise<void> {
    const id: string = model?.id ?? 'default';
    let install = this.speechInstalls.get(id);
    if (install) return install;
    install = (async () => {
      try {
        this.log('info', `voice: downloading the ${model?.label?.toLowerCase() ?? 'better dictation'} model in the background`);
        this.voiceDownloading = model?.label ?? 'Dictation';
        this.emitStatus();
        await mod.installDictationModel({ dataDir: this.opts.dataDir, signal: this.shutdownSignal, ...(model ? { model } : {}) });
        this.log('info', `voice: ${model?.label?.toLowerCase() ?? 'dictation'} model ready`);
      } catch (error) {
        this.log('warn', `voice: dictation model download: ${(error as Error).message}`);
        return;
      } finally {
        this.speechInstalls.delete(id);
        if (this.voiceDownloading === (model?.label ?? 'Dictation')) this.voiceDownloading = null;
        this.emitStatus();
      }
      await this.reloadVoice();
    })();
    this.speechInstalls.set(id, install);
    return install;
  }

  private async refreshHotwords(): Promise<void> {
    try {
      const apps = await this.driver!.call('apps.list', {});
      for (const a of apps) if (a.name.length >= 3 && !/helper|agent|service/i.test(a.name)) this.hotwords.add(a.name);
    } catch {
      // driver not ready
    }
  }

  private onHotkey(id: string, phase: 'down' | 'up'): void {
    this.opts.emit({ type: 'hotkey', id, phase });
    if (id === 'stop' && phase === 'down') {
      this.stopTask();
      return;
    }
    if (id === 'ptt' && phase === 'down') {
      // A press while paused resumes the task; Wayward.app sends task.resume for that.
      this.task?.suppressActivity(1500);
    }
  }

  private ensureListener(): VoiceListener | null {
    if (this.listener) return this.listener;
    if (!this.voice) {
      this.opts.emit({ type: 'log', level: 'warn', message: 'Voice is not ready' });
      return null;
    }
    const voice = this.voice;
    this.listener = new VoiceListener({
      open: (onEvent) => {
        this.hotwords.add(this.settings.get().wakeWord);
        const voiceprint = this.settings.get().voiceMatch === false ? null : this.voiceprint.forEngine();
        return voice.listen({ hotwords: [this.settings.get().wakeWord, ...[...this.hotwords].slice(0, 80)], onEvent, ...(voiceprint ? { voiceprint } : {}) });
      },
      wakeWord: () => this.settings.get().wakeWord,
      selfSpeaking: () => performance.now() < this.speakingUntil,
      // A question or a confirm card is up: the reply needs no name (only speech that starts after it counts).
      // Not with a screen reader running: it reads the card aloud ("Don't Delete", "Delete"), and the mic
      // would take that as the user's answer. Then a reply goes through the talk hotkey.
      expectingAnswer: () => !this.screenReader && (!!this.task?.awaitingAnswer || !!this.pending),
      busy: () => !!this.task || !!this.pending || performance.now() < this.speakingUntil,
      onState: (state, via) => {
        this.opts.emit({ type: 'voice.state', state, via });
        if (state === 'addressed') {
          voice.stopSpeaking();
          this.task?.suppressActivity(60_000);
          // Talking over a running task: it takes no further action until the words arrive.
          if (this.task && !this.task.awaitingAnswer && !this.pending) this.task.hold(6000);
          if (!this.task) this.opts.emit({ type: 'task.phase', taskId: '', phase: 'listening' });
        } else if (this.task) {
          this.task.release();
          // Activity was ignored while the user talked (a held talk key repeats); a mouse grab counts again now.
          this.task.endSuppression(1500);
        } else {
          this.speculator.abort();
          this.opts.emit({ type: 'task.phase', taskId: '', phase: 'idle' });
        }
      },
      onPartial: (text) => this.opts.emit({ type: 'voice.partial', text }),
      onLevel: (rms) => this.opts.emit({ type: 'voice.level', rms }),
      onWarm: () => this.warmForCommand(),
      onPause: (text) => void this.speculate(text, true),
      onDraft: (text) => this.speculateDraft(text),
      onResume: () => {
        this.speculator.abort();
        this.draftPending = null;
      },
      isEcho: (text) => this.isEcho(text),
      onBargeIn: () => {
        this.voice?.stopSpeaking();
        this.speakingUntil = 0;
      },
      decisive: (text, final) => this.isDecisive(text, final),
      taskRunning: () => !!this.task && !this.task.awaitingAnswer && !this.pending,
      onCommand: (text, info) => this.onSpokenCommand(text, info),
      onStop: () => this.onSpokenStop(),
      voiceOf: (v) => (this.settings.get().voiceMatch === false ? 'unknown' : this.voiceprint.verdict(v)),
      enroll: (vs, strong) => {
        if (this.settings.get().voiceMatch === false) return;
        const was = this.voiceprint.ready;
        this.voiceprint.enroll(vs, strong);
        // Just learned: reopen the stream (between utterances) so the engine gets the voice too.
        if (!was && this.voiceprint.ready) setTimeout(() => this.listener?.refreshName(), 0);
      },
      log: (level, message) => this.log(level, message),
    });
    return this.listener;
  }

  private voiceBegin(ambient: boolean): void {
    const listener = this.ensureListener();
    if (!listener) return;
    if (ambient) listener.startAmbient();
    else listener.startSession();
  }

  /** "Stop" heard while busy (often from the live words, before the user finished saying it). */
  private onSpokenStop(): void {
    this.log('info', 'heard: stop');
    this.opts.emit({ type: 'voice.final', text: 'Stop' });
    if (this.holdSpoken && !this.task && !this.pending) return;
    this.stopTask();
    this.voice?.stopSpeaking();
    this.speakingUntil = 0;
    this.emitIdleIfNothingRuns();
  }

  /**
   * The app shows "thinking" as soon as it has the words (voice.final). When they
   * start nothing (a lone "stop", a stray word), say so, or it shows that forever.
   */
  private emitIdleIfNothingRuns(): void {
    if (!this.task && !this.pending) this.opts.emit({ type: 'task.phase', taskId: '', phase: 'idle' });
  }

  /** A task that could not start at all: the app is waiting for it, so say why. */
  private startFailed(error: unknown): void {
    const message = (error as Error).message;
    this.log('warn', message);
    if (!this.task) this.opts.emit({ type: 'task.done', taskId: '', summary: message, ok: false, steps: 0, elapsedMs: 0 });
  }

  /** Forget the learned voice (Settings › Voice). */
  forgetVoice(): void {
    this.voiceprint.reset();
    this.log('info', 'voice: voiceprint forgotten');
  }

  private onSpokenCommand(spoken: string, info: CommandInfo): void {
    // The speculated wording when only case or punctuation differ, so the task's first call matches it.
    const text = !this.task && this.specText && sameWords(spoken, this.specText) ? this.specText : spoken;
    this.task?.suppressActivity(1500);
    this.log('info', `heard (${info.via}): ${process.env.WAYWARD_DEBUG ? text : `${text.split(/\s+/).length} words`}`);
    this.opts.emit({ type: 'voice.final', text });
    if (this.holdSpoken && !this.task && !this.pending) return;
    // In a conversation nothing needs the name, so a lone word from noise or the
    // room ("Listening.", "Okay.") would start a task. Real one-word commands
    // still work: control words, fast-path ones, or with the name.
    if (info.via === 'conversation' && !this.task && !this.pending && strayWord(text, (t) => !!matchFastPath(t))) {
      this.log('info', 'voice: one stray word in a conversation; not a command');
      this.emitIdleIfNothingRuns();
      return;
    }
    if (this.screenReader && info.via !== 'hotkey' && (this.pending || this.task?.awaitingAnswer)) {
      // The name alone isn't enough either: the card's own title says "Wayward". "Stop" still stops.
      if (controlWord(text, this.settings.get().wakeWord) === 'stop') return this.stopTask();
      this.log('info', 'voice: a screen reader is on; answers go through the talk hotkey');
      this.emitIdleIfNothingRuns();
      return;
    }
    this.routeUtterance(text, info.addressedAt, info.via === 'conversation');
    this.emitIdleIfNothingRuns();
  }

  // ── Getting ahead while the user talks ───────────────────────────────────

  /** One line about the task just before, if it ended in the last few minutes. */
  private followUp(): string | null {
    const t = this.lastTask;
    if (!t || Date.now() - t.endedAt > 3 * 60_000) return null;
    const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    return `"${clip(t.request, 160)}" (${t.ok ? 'done' : 'failed'}: ${clip(t.summary, 200)})`;
  }

  /** Addressed: fix the command's clock and evaluate the prompt up to the request. */
  private warmForCommand(): void {
    this.commandNow = new Date();
    this.commandPrev = this.followUp();
    this.commandSession = newChatSession();
    if (this.task || !this.driver || !this.models || !this.profile) return;
    const seq = ++this.specSeq;
    const pilot = this.models.pilot();
    const session = this.commandSession;
    void new TaskSession(this.sessionDeps(''), '', { now: this.commandNow, previous: this.commandPrev, chatSession: session })
      .firstTurn(pilot)
      .then(({ messages }) => {
        if (seq === this.specSeq && !this.task) this.speculator.warm(pilot, messages, session);
      })
      .catch((error) => this.log('debug', `warm: ${(error as Error).message}`));
  }

  /**
   * Build the first turn this command would make and start it. Nothing acts
   * on it until the command is sent; a sent command whose words match
   * (ignoring case and punctuation) reuses it. `replace`: a pause (latest
   * words) takes the slot from an older draft.
   */
  private async speculate(text: string, replace = false): Promise<void> {
    if (this.task || this.pending || !this.driver || !this.models || !this.profile) return;
    if (matchFastPath(text) || controlWord(text)) return;
    if (sameWords(text, this.specText) && this.speculator.active) return;
    if (!replace && (this.specBuilding || this.speculator.busy)) {
      this.draftPending = text;
      return;
    }
    const seq = ++this.specSeq;
    const pilot = this.models.pilot();
    this.specBuilding = true;
    try {
      const overheard = this.listener?.addressedVia === 'conversation';
      this.commandSession ??= newChatSession();
      const session = this.commandSession;
      const first = await new TaskSession(this.sessionDeps(text), text, { now: this.commandNow ?? undefined, previous: this.commandPrev, overheard, chatSession: session }).firstTurn(pilot);
      if (seq !== this.specSeq || this.task) return;
      this.specText = text;
      this.speculator.start(pilot, { messages: first.messages, grammar: first.grammar, thinking: false, maxTokens: 220, session });
    } catch (error) {
      this.log('debug', `speculate: ${(error as Error).message}`);
    } finally {
      if (seq === this.specSeq) this.specBuilding = false;
    }
  }

  /** Live words while the user talks: speculate on them when the slot is free, else keep the latest for later. */
  private speculateDraft(text: string): void {
    if (sameWords(text, this.specText) && this.speculator.active) return;
    void this.speculate(text);
  }

  private specText = '';
  private specBuilding = false;
  private draftPending: string | null = null;

  /** Was this utterance (begun while Wayward talked) just Wayward's own voice? */
  private isEcho(text: string): boolean {
    const heard = wordsOf(text);
    if (!heard.length) return true;
    const said = new Set(wordsOf(this.lastSaid));
    const inSaid = heard.filter((w) => said.has(w)).length;
    return heard.length <= 2 ? inSaid === heard.length : inSaid / heard.length >= 0.6;
  }

  /** A reply that settles what is waiting: approve on the final words, decline even on live ones. */
  private isDecisive(text: string, final: boolean): boolean {
    const p = this.pending;
    if (!p) return false;
    const v = spokenAnswer(text, p.req, Infinity, p.shownAt, p.asked);
    return final ? v !== null : v === false;
  }

  /**
   * What a spoken utterance means depends on what is waiting for one.
   * Listening can outlive the moment a confirm card appears, so speech only
   * approves if Wayward was addressed after the card did.
   */
  routeUtterance(text: string, listenStartedAt = Infinity, overheard = false): void {
    if (this.pending) {
      const verdict = spokenAnswer(text, this.pending.req, listenStartedAt, this.pending.shownAt, this.pending.asked);
      if (listenStartedAt < this.pending.shownAt) this.log('info', 'speech began before the confirm card: not counted as an answer');
      if (verdict !== null) this.replyConfirm(this.pending.req.confirmId, verdict);
      return;
    }
    const name = this.settings.get().wakeWord;
    if (this.task) {
      const control = controlWord(text, name);
      if (control === 'stop') return this.stopTask();
      if (control === 'pause') return void this.task.pause('Paused: say “resume” or press the hotkey');
      if (control === 'resume') return void this.task.resume();
      if (control === 'sleep') return;
      if (!this.task.answer(text)) this.task.steer(text);
      return;
    }
    if (controlWord(text, name) === 'stop') {
      this.voice?.stopSpeaking();
      this.speakingUntil = 0;
      return;
    }
    if (controlWord(text, name)) return;
    // "Go to Google." … "and open it": the first half ran on the fast path and
    // finished before the rest arrived, so the rest can't steer it. Run the
    // whole sentence (a fast-path step is safe to repeat; the task sees it done).
    const prev = this.lastTask;
    if (prev && prev.source === 'voice' && prev.fastPath && Date.now() - prev.endedAt < CONTINUE_MS) {
      const whole = continuation(prev.request, text);
      if (whole) {
        this.log('info', 'voice: the rest of the command that just ran; running it whole');
        text = whole;
      }
    }
    const chatSession = this.commandSession ?? undefined;
    this.commandSession = null;
    void this.runTask(text, 'voice', { now: this.commandNow ?? undefined, previous: this.commandPrev, overheard, chatSession }).catch((error) => this.startFailed(error));
  }

  // ── Tasks ─────────────────────────────────────────────────────────────────

  /** Session dependencies; speculation uses the same ones so its first call matches the task's. */
  private sessionDeps(text: string): SessionDeps {
    return {
      driver: this.driver!,
      pilot: this.models ? this.speculator.wrap(this.models.pilot()) : null,
      profile: this.profile!,
      settings: () => this.settings.get(),
      scripts: this.scripts,
      emit: (e) => {
        // Hands-free: a spoken task reads its question aloud; the reply needs no name.
        if (e.type === 'task.ask') this.log('info', `task: asked the user (${e.question.split(/\s+/).length} words)`);
        if (e.type === 'task.ask' && this.taskSource === 'voice' && !this.screenReader) this.say(e.question); // else Wayward.app reads it out
        this.opts.emit(e);
      },
      confirm: (req, signal) => this.askConfirm(req, signal),
      screenReader: () => this.screenReader,
      audit: (e) => this.audit.append(e),
      memory: () => (this.settings.get().memoryEnabled ? this.memory.snippet(text) : null),
      language: () => {
        const lang = this.spokenLanguage();
        return lang.code === 'en' ? null : lang.name;
      },
      protectedPaths: this.protectedPaths,
      log: this.log,
    };
  }

  async runTask(text: string, source: 'voice' | 'text' | 'mcp' | 'cli', opts: { now?: Date; previous?: string | null; overheard?: boolean; chatSession?: string } = {}): Promise<TaskOutcome> {
    if (this.task) {
      if (this.task.answer(text)) return this.taskPromise!;
      throw new Error('a task is already running');
    }
    if (!this.driver) throw new Error(this.driverDetail ?? 'WaywardDriver is not connected');
    if (!this.models || !this.profile) throw new Error('models are not configured');
    if (source !== 'voice') this.speculator.abort();
    this.taskSource = source;
    const session = new TaskSession(this.sessionDeps(text), text, { now: opts.now, previous: opts.previous !== undefined ? opts.previous : this.followUp(), overheard: source === 'voice' && !!opts.overheard, chatSession: opts.chatSession });
    this.task = session;
    this.listener?.syncPartials();
    this.log('info', `task (${source}): ${text}`);
    await this.setStopHotkey(true);
    this.emitStatus();
    this.taskPromise = session.run();
    let notForMe = false;
    try {
      const outcome = await this.taskPromise;
      if (outcome.notForMe) {
        notForMe = true;
        this.log('info', `voice: talk to someone else, not a command (${outcome.elapsedMs} ms)`);
        return outcome;
      }
      this.lastTask = { request: text, ok: outcome.ok, summary: outcome.summary, endedAt: Date.now(), source, fastPath: !!outcome.fastPath };
      this.log('info', `task ${outcome.ok ? 'done' : 'failed'} in ${outcome.elapsedMs} ms, ${outcome.turns} turns, ${outcome.steps} steps, prompt ${outcome.promptTokens} (evaluated ${outcome.evaluatedTokens}): ${outcome.summary}`);
      if (this.settings.get().speakResults && outcome.summary) this.say(outcome.summary);
      return outcome;
    } finally {
      // Said after the task last read the user's words (it was ending): run next, not dropped.
      const unheard = session.takeUnheard();
      this.task = null;
      this.taskPromise = null;
      this.taskSource = null;
      this.listener?.syncPartials();
      this.listener?.keepConversation();
      await this.setStopHotkey(false);
      this.emitStatus();
      if (unheard.length && !notForMe && !session.signal.aborted) {
        this.log('info', 'voice: words said as the task ended; running them next');
        this.routeUtterance(unheard.join(' '));
      }
    }
  }

  stopTask(): void {
    if (this.pending) this.replyConfirm(this.pending.req.confirmId, false, 'stopped');
    this.task?.stop();
  }

  private askConfirm(asked0: ConfirmRequest, signal: AbortSignal): Promise<boolean> {
    // Nothing goes ahead on its own while someone listens to a screen reader: a
    // few seconds of countdown is gone before the card has been read out.
    const req = this.screenReader && asked0.countdownSec != null ? { ...asked0, countdownSec: null } : asked0;
    return new Promise((resolve) => {
      const countdownMs = req.countdownSec != null ? req.countdownSec * 1000 + 250 : null;
      const timer = this.confirmTimer(req, countdownMs);
      const asked = this.taskSource === 'voice';
      const countdown = countdownMs != null ? { endsAt: performance.now() + countdownMs, heldLeftMs: null } : null;
      this.pending = { req, resolve, timer, shownAt: performance.now(), asked, countdown };
      // Short, and without the words of an answer, so its echo is never taken for one.
      // With a screen reader on, Wayward.app has the card read out instead (with how to answer).
      if (asked && !this.screenReader) this.say(this.spokenLanguage().code === 'en' ? `${req.title}. Shall I?` : spoken().vocab.shallI);
      signal.addEventListener('abort', () => this.replyConfirm(req.confirmId, false, 'stopped'), { once: true });
      this.opts.emit({ type: 'confirm.request', confirm: req });
    });
  }

  /** Speak; speech that starts while Wayward talks is not heard as the user. */
  private lastSaid = '';

  private say(text: string): void {
    if (!this.voice || !text) return;
    this.lastSaid = text;
    this.voice.stopSpeaking();
    this.opts.emit({ type: 'speak', text });
    this.speakingUntil = performance.now() + 60_000;
    this.listener?.syncPartials();
    const seq = ++this.saySeq;
    void this.voice
      .speak(text)
      .catch(() => undefined)
      .finally(() => {
        if (seq !== this.saySeq) return; // interrupted by a newer prompt
        this.speakingUntil = performance.now() + 400;
        this.listener?.keepConversation();
      });
  }
  private saySeq = 0;

  /** Goes ahead after `countdownMs`, or with none, declines after the timeout. */
  private confirmTimer(req: ConfirmRequest, countdownMs: number | null): NodeJS.Timeout {
    return setTimeout(() => {
      if (this.pending?.req.confirmId !== req.confirmId) return;
      this.replyConfirm(req.confirmId, countdownMs != null, countdownMs != null ? 'countdown' : 'timeout');
    }, countdownMs ?? CONFIRM_TIMEOUT_MS);
  }

  /** Hold a countdown card while the pointer is on it (it never goes ahead while held), or let it run again. */
  holdConfirm(confirmId: string, on: boolean): void {
    const p = this.pending;
    if (!p || p.req.confirmId !== confirmId || !p.countdown) return;
    const c = p.countdown;
    if (on && c.heldLeftMs == null) {
      if (p.timer) clearTimeout(p.timer);
      c.heldLeftMs = Math.max(0, c.endsAt - performance.now());
      p.timer = this.confirmTimer(p.req, null);
    } else if (!on && c.heldLeftMs != null) {
      if (p.timer) clearTimeout(p.timer);
      const left = Math.max(MIN_RESUME_MS, c.heldLeftMs);
      c.heldLeftMs = null;
      c.endsAt = performance.now() + left;
      p.timer = this.confirmTimer(p.req, left);
    }
  }

  replyConfirm(confirmId: string, approve: boolean, reason: 'user' | 'countdown' | 'stopped' | 'timeout' = 'user'): void {
    const p = this.pending;
    if (!p || p.req.confirmId !== confirmId) return;
    this.pending = null;
    if (p.timer) clearTimeout(p.timer);
    this.audit.append({ taskId: p.req.taskId, at: new Date().toISOString(), kind: 'action', action: `confirm ${p.req.title}`, risk: p.req.risk, verdict: approve ? 'approved' : 'declined', outcome: reason });
    this.opts.emit({ type: 'confirm.closed', confirmId, approved: approve, reason });
    p.resolve(approve);
  }

  get pendingConfirm(): ConfirmRequest | null {
    return this.pending?.req ?? null;
  }

  // ── Status + commands ─────────────────────────────────────────────────────

  status(): CoreStatus {
    return {
      driver: this.driverState,
      driverDetail: this.driverDetail,
      permissions: this.permissions,
      tier: this.profile?.id ?? null,
      detectedTier: this.detectedTier,
      profile: this.profile?.label ?? null,
      models: this.models?.status() ?? [],
      voice: this.voiceState,
      language: this.spokenLanguage().code,
      ...(this.voiceDownloading ? { voiceDownloading: this.voiceDownloading } : {}),
      task: this.task ? { taskId: this.task.taskId, phase: this.task.currentPhase, request: this.task.request } : null,
    };
  }

  private emitStatus(): void {
    this.opts.emit({ type: 'status', status: this.status() });
  }

  async handle(cmd: CoreCommand): Promise<void> {
    try {
      switch (cmd.type) {
        case 'init':
          return;
        case 'task.start':
          void this.runTask(cmd.text, cmd.source).catch((error) => this.startFailed(error));
          return;
        case 'task.stop':
          this.stopTask();
          return;
        case 'task.pause':
          this.task?.pause('Paused: press the hotkey to resume');
          return;
        case 'task.resume':
          this.task?.resume();
          return;
        case 'task.answer':
          this.task?.answer(cmd.text);
          return;
        case 'confirm.reply':
          this.replyConfirm(cmd.confirmId, cmd.approve);
          return;
        case 'confirm.hold':
          this.holdConfirm(cmd.confirmId, cmd.on);
          return;
        case 'voice.begin':
          this.log('info', `voice: begin (${cmd.ambient ? 'always listening' : 'one command'}; engine ${this.voice ? 'ready' : 'not ready'})`);
          this.audioFrames = 0;
          this.voiceBegin(!!cmd.ambient);
          return;
        case 'voice.audio':
          if (this.audioFrames++ === 0) this.log('info', `voice: audio arriving (listener ${this.listener?.state ?? 'none'})`);
          this.listener?.accept(cmd.pcm);
          return;
        case 'voice.press':
          this.task?.suppressActivity(1500);
          this.ensureListener()?.press();
          return;
        case 'voice.end':
          this.listener?.stop();
          return;
        case 'voice.cancel':
          this.listener?.cancel();
          return;
        case 'voice.hold':
          this.holdSpoken = !!cmd.on;
          return;
        case 'a11y.screenReader':
          if (this.screenReader !== !!cmd.on) this.log('info', `screen reader ${cmd.on ? 'on' : 'off'}`);
          this.screenReader = !!cmd.on;
          return;
        case 'a11y.announce':
          if (!this.screenReader || !cmd.text.trim()) return;
          if (cmd.speak) return this.say(cmd.text.slice(0, 400));
          if (this.driver) {
            this.driver.call('a11y.announce', { text: cmd.text.slice(0, 400), assertive: !!cmd.assertive }).catch((error) => this.log('debug', `announce: ${(error as Error).message}`));
          }
          return;
        case 'settings.get':
          this.opts.emit({ type: 'settings', settings: this.settings.get() });
          return;
        case 'settings.set':
          this.settings.set(cmd.patch);
          return;
        case 'secrets.set':
          this.secrets = new Map(Object.entries(cmd.secrets ?? {}).filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.length > 0));
          return;
        case 'status.get':
          this.emitStatus();
          return;
        case 'models.prepare':
          await this.models?.prepare();
          await this.prewarm();
          return;
        case 'permissions.request':
          if (cmd.kind === 'microphone') return; // Wayward.app asks for its own microphone access
          await this.driver?.call('permissions.request', { kind: cmd.kind });
          return;
        case 'permissions.reset': {
          const r = await this.driver?.call('permissions.reset', { kind: cmd.kind });
          this.log(r?.reset === false ? 'warn' : 'info', `permissions.reset ${cmd.kind}: ${JSON.stringify(r ?? null)}`);
          return;
        }
        case 'driver.install':
          await this.installDriver();
          return;
        case 'calibrate': {
          const r = await this.models!.calibrate();
          this.opts.emit({ type: 'calibration', result: { tier: this.profile!.id, prefillTokPerSec: r.prefillTokPerSec, decodeTokPerSec: r.decodeTokPerSec, chip: this.system?.chip ?? 'unknown', memBytes: this.system?.memBytes ?? os.totalmem() } });
          return;
        }
        case 'shutdown':
          await this.shutdown();
          return;
      }
    } catch (error) {
      this.log('error', `${cmd.type}: ${(error as Error).message}`);
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.shutdownCtl.abort();
    this.stopTask();
    if (this.taskPromise) await Promise.race([this.taskPromise, new Promise((r) => setTimeout(r, 3000))]);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.models?.shutdown();
    this.listener?.dispose();
    await this.voice?.dispose().catch(() => undefined);
    this.driver?.close();
    this.logStream?.end();
  }
}

/**
 * Voice approval while a card is up (PLAN §5.5): irreversible actions need the
 * verb repeated ("send it"); notable ones accept a plain yes. Returns null when
 * the utterance is neither approval nor refusal.
 */
/** voiceApproval, counted only when listening started after the card appeared. */
const wordsOf = (s: string): string[] => s.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').split(/\s+/).filter(Boolean);
/** The same words, ignoring case and punctuation. */
export const sameWords = (a: string, b: string): boolean => !!a && !!b && wordsOf(a).join(' ') === wordsOf(b).join(' ');

export function spokenAnswer(text: string, req: Pick<ConfirmRequest, 'verb' | 'risk'>, listenStartedAt: number, shownAt: number, asked = false): boolean | null {
  if (listenStartedAt < shownAt) return null;
  const v = voiceApproval(text, req);
  // Wayward asked out loud and the reply is a plain yes and nothing else: that answers it,
  // even for what can't be undone. A "yes" inside a longer sentence does not.
  if (v === null && asked && plainYes(text)) return true;
  return v;
}

/** "Yes", "yeah, do it", "go ahead please": a whole reply that is only a yes (in English or the chosen language). */
export function plainYes(text: string): boolean {
  const t = text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (/^((wayward|ok|okay) )?(yes|yeah|yep|yup|sure|do it|go ahead|go for it|confirm|approve|approved)( (yes|do it|go ahead|please|thanks|thank you))*$/.test(t)) return true;
  return localYes(text);
}

/** The chosen language's yes, alone or said twice ("ja, ja", "はい"), perhaps after "okay". */
function localYes(text: string): boolean {
  const yes = spoken().sets.yes;
  if (!yes.size) return false;
  let ws = spokenWords(text).map((w) => w.norm);
  while (ws.length > 1 && (ws[0] === 'ok' || ws[0] === 'okay' || ws[0] === 'wayward')) ws = ws.slice(1);
  if (!ws.length || ws.length > 6) return false;
  const whole = ws.join('');
  if (yes.has(whole)) return true;
  // Each part a yes: "ja, mach", "sí, hazlo", "はい お願いします".
  for (let i = 1; i < ws.length; i += 1) if (yes.has(ws.slice(0, i).join('')) && yes.has(ws.slice(i).join(''))) return true;
  return false;
}

export function voiceApproval(text: string, req: Pick<ConfirmRequest, 'verb' | 'risk'>): boolean | null {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim()} `;
  if (/ (no|nope|cancel|stop|don't|do not|abort|wait|never ?mind|nicht|non|nein) /.test(t)) return false;
  if (localNo(text)) return false;
  const verbWords = req.verb.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  const saysVerb = verbWords.length > 0 && verbWords.every((w) => t.includes(` ${w} `) || t.includes(` ${w}s `) || t.includes(` ${w}d `) || t.includes(` ${w}ed `));
  if (saysVerb) return true;
  // The verb in another language, as the risk lists know it ("senden", "envoyer", "送信").
  if (localVerb(text, req.verb)) return true;
  if (req.risk === 'notable' && / (yes|yeah|yep|ok|okay|sure|go ahead|do it|approve|confirm|ja|oui|sí|si) /.test(t)) return true;
  if (req.risk === 'notable' && localYes(text)) return true;
  return null;
}

/** A refusal word of the chosen language anywhere in the reply ("nein, warte", "不要"). */
function localNo(text: string): boolean {
  const no = spoken().words.no;
  if (!no.size) return false;
  const ws = spokenWords(text).map((w) => w.norm);
  if (ws.some((w) => no.has(w))) return true;
  // A whole short reply that is a refusal phrase ("하지 마", "لا شكرا").
  return ws.length <= 3 && spoken().sets.no.has(compact(text));
}

function localVerb(text: string, verb: string): boolean {
  if (spokenLanguage().code === 'en') return false;
  const word = IRREVERSIBLE_WORDS.find((w) => w.verb === verb) ?? NOTABLE_WORDS.find((w) => w.verb === verb);
  return !!word && word.pattern.test(text);
}
