// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Starts, feeds and supervises the voice engine child process, and implements
 * the `VoiceEngine` API on top of it.
 *
 * Lifecycle ported from Minnow `server/voice/engine-host.js` (27dca8151): the
 * child starts on first use, stays warm while voice is in use, and exits after
 * `idleMs` without a session, which frees all its memory (unless core marks
 * STT resident). A crash is reported to every open listen; the next use starts
 * a fresh child. Listens written fresh for Wayward: a host-side copy of the
 * audio lets a listen survive a crash (the audio after its last final is
 * decoded again by the new child) and lets a short command the VAD never
 * caught still be transcribed in one whole-buffer decode.
 */

import { fork } from 'node:child_process';
import type { ChildProcess, ForkOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ListenEvent, ListenHandle, VoiceEngine, VoiceModelPaths, Voiceprint } from './api.ts';
import { correctHotwords, normalizeHotwords } from './hotwords.ts';
import type { ChildMessage, HostMessage } from './engine/protocol.ts';
import { SAMPLE_RATE, concatInt16, rmsInt16 } from './pcm.ts';
import { SystemSpeaker } from './speak.ts';
import type { SpeakerOptions } from './speak.ts';

// ESM has import.meta.url; a CommonJS bundle has an empty import.meta and a real require.
const nodeRequire: NodeJS.Require = import.meta.url ? createRequire(import.meta.url) : require;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type VoiceLog = (level: LogLevel, msg: string) => void;

export const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_READY_TIMEOUT_MS = 20_000;
const STOP_GRACE_MS = 2_000;
/** Audio a listen keeps for the fallback and crash recovery: 5 minutes. */
const MAX_KEPT_SAMPLES = SAMPLE_RATE * 300;
/** Fallback and recovery decode in pieces no longer than this. */
const DECODE_PIECE_SAMPLES = SAMPLE_RATE * 20;
/** A listen with no chunk louder than this (about -46 dBFS) had no audio worth a fallback decode. */
const FALLBACK_MIN_RMS = 0.005;
/** At least this much audio for a fallback decode (a clipped "go" is about 0.2 s). */
const FALLBACK_MIN_SAMPLES = Math.round(SAMPLE_RATE * 0.1);
/** Silence put around fallback and recovery audio: Parakeet clips words that start at sample 0. */
const DECODE_PAD_SAMPLES = Math.round(SAMPLE_RATE * 0.25);
/** stop() never waits longer than this plus the audio's own duration. */
const STOP_TIMEOUT_BASE_MS = 15_000;

export interface CreateVoiceEngineOptions {
  models: VoiceModelPaths;
  /** Engine child entry. Default: ./engine/child.ts next to this module. Packagers pass the bundled voice-child.js. */
  childEntry?: string;
  /** Runtime that runs the child. Default: process.execPath (Electron sets ELECTRON_RUN_AS_NODE=1). */
  execPath?: string;
  /** Recognition threads. Default: 2 to 4 depending on core count. */
  threads?: number;
  /** Unload the child after this long without a listen. Default 10 minutes; 0 or Infinity keeps it resident. */
  idleMs?: number;
  log?: VoiceLog;
  /** sherpa-onnx contextual biasing score for hotwords. Default 3. */
  hotwordsScore?: number;
  /** Beam width for modified_beam_search. Default 4. */
  maxActivePaths?: number;
  /** Partial cadence in ms of audio. Default 400 (Minnow's). */
  partialEveryMs?: number;
  readyTimeoutMs?: number;
  /** System voice options (voice name, rate). */
  speech?: Omit<SpeakerOptions, 'spawn'>;
  /** The language spoken (BCP 47); the system voice speaks it. */
  language?: string;
  /** Test hook. */
  spawn?: (entry: string, options: ForkOptions) => ChildProcess;
}

/**
 * Threads for recognition: enough to be quick, few enough to leave the pilot
 * model its cores. Qwen3-ASR's decoder writes one token at a time, so it gets
 * up to half the cores (4 on an 8-core Mac; ~30% faster than 2).
 */
export function engineThreadCount(cores = os.availableParallelism?.() ?? os.cpus().length, kind?: VoiceModelPaths['dictationKind']): number {
  return Math.min(4, Math.max(2, Math.floor(cores / (kind === 'qwen3' ? 2 : 4))));
}

/** ./engine/child.ts next to this module. */
export function defaultChildEntry(): string {
  return fileURLToPath(new URL('./engine/child.ts', import.meta.url));
}

/** Folder of the platform's sherpa-onnx binaries, outside app.asar. */
export function sherpaLibraryDir(): string {
  const platform = process.platform === 'win32' ? 'win' : process.platform;
  try {
    const pkg = nodeRequire.resolve(`sherpa-onnx-${platform}-${process.arch}/package.json`);
    return path.dirname(pkg).replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  } catch {
    return '';
  }
}

export function engineEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  // The addon finds its dylibs via @loader_path; this only helps unusual layouts.
  const libDir = sherpaLibraryDir();
  if (libDir && process.platform === 'darwin') {
    env.DYLD_LIBRARY_PATH = [libDir, base.DYLD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  return env;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type ExitInfo = { ev: '__exit'; crashed: boolean; reason: string };
type Route = (message: ChildMessage | ExitInfo) => void;

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/**
 * The engine host. Implements `VoiceEngine`, plus a few controls for core
 * (`setResident`, `pid`, `running`).
 */
export class VoiceEngineHost implements VoiceEngine {
  readonly models: VoiceModelPaths;
  readonly entry: string;
  readonly execPath: string;
  readonly threads: number;
  readonly hotwordsScore: number;
  readonly maxActivePaths: number;
  readonly partialEveryMs: number | undefined;
  readonly readyTimeoutMs: number;
  idleMs: number;
  readonly log: VoiceLog;
  private readonly spawnChild: (entry: string, options: ForkOptions) => ChildProcess;
  private readonly speaker: SystemSpeaker;

  private child: ChildProcess | null = null;
  private ready = false;
  private starting: Promise<void> | null = null;
  /** Messages sent while the child was starting, flushed on `ready`. */
  private outbox: HostMessage[] = [];
  /** Bumped on every spawn; a route opened on an older generation is gone. */
  generation = 0;
  private readonly routes = new Map<string, Route>();
  private readonly listens = new Set<HostListen>();
  private readonly warms = new Map<number, Pending<void>>();
  private readonly decodes = new Map<number, Pending<string>>();
  private seq = 0;
  private warmed: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private resident = false;
  private disposed = false;
  private stopping = new Set<ChildProcess>();
  /** Crashes in quick succession slow restarts down. */
  private recentCrashes = 0;
  private lastCrashAt = 0;

  constructor(options: CreateVoiceEngineOptions) {
    if (!options?.models?.dictationDir || !options.models.vadPath) {
      throw new Error('createVoiceEngine needs models.dictationDir and models.vadPath');
    }
    this.models = { ...options.models };
    this.entry = options.childEntry ?? defaultChildEntry();
    this.execPath = options.execPath ?? process.execPath;
    this.threads = options.threads ?? engineThreadCount(undefined, this.models.dictationKind);
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    // 1.5: at 3 the 0.6B model hears app names in keyboard clicks and chatter
    // (eval/stt/bench.ts), which an always-on mic turns into phantom commands.
    this.hotwordsScore = options.hotwordsScore ?? 1.5;
    this.maxActivePaths = options.maxActivePaths ?? 4;
    this.partialEveryMs = options.partialEveryMs;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.log = options.log ?? (() => {});
    this.spawnChild = options.spawn ?? ((entry, forkOptions) => fork(entry, [], forkOptions));
    this.speaker = new SystemSpeaker({ ...options.speech, ...(options.language ? { language: options.language } : {}) });
  }

  /** True while a child process is alive. */
  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** The child's pid, when it runs. */
  get pid(): number | undefined {
    return this.running ? this.child?.pid : undefined;
  }

  /** Keep STT loaded regardless of idle time (core: "STT stays resident"). */
  setResident(resident: boolean): void {
    this.resident = resident;
    if (resident) this.clearIdle();
    else this.armIdle();
  }

  // ── VoiceEngine ──────────────────────────────────────────────────────────

  warm(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('The voice engine was disposed.'));
    if (this.warmed) return this.warmed;
    const warmed = this.start().then(() => {
      const id = ++this.seq;
      const done = new Promise<void>((resolve, reject) => this.warms.set(id, { resolve, reject }));
      this.post({ op: 'warm', id });
      return done;
    });
    this.warmed = warmed;
    warmed.then(
      () => this.armIdle(),
      (error: unknown) => {
        if (this.warmed === warmed) this.warmed = null;
        this.log('error', `voice: warm failed: ${messageOf(error)}`);
      },
    );
    return warmed;
  }

  listen(opts: { onEvent: (e: ListenEvent) => void; hotwords?: string[]; voiceprint?: Voiceprint }): ListenHandle {
    if (this.disposed) throw new Error('The voice engine was disposed.');
    const listen = new HostListen(this, opts.onEvent, normalizeHotwords(opts.hotwords), opts.voiceprint);
    this.listens.add(listen);
    listen.open();
    return listen.handle;
  }

  speak(text: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('The voice engine was disposed.'));
    return this.speaker.speak(text);
  }

  stopSpeaking(): void {
    this.speaker.stop();
  }

  /** Speak this language from now on. */
  setLanguage(code: string): void {
    this.speaker.setLanguage(code);
  }

  setSpeakerModel(path: string): void {
    if (this.models.speakerPath === path) return;
    this.models.speakerPath = path;
    if (this.running) this.post({ op: 'speaker.model', path });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.speaker.stop();
    for (const listen of [...this.listens]) listen.abandon('The voice engine was disposed.');
    await this.stop();
  }

  // ── Child lifecycle ─────────────────────────────────────────────────────

  /** Start the child if it is not running; resolves once it answered `ready`. */
  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('The voice engine was disposed.'));
    if (this.running && this.ready) return Promise.resolve();
    if (this.starting) return this.starting;
    const delay = this.restartDelay();
    const starting = (delay ? sleep(delay) : Promise.resolve()).then(() => this.spawn());
    this.starting = starting;
    const clear = () => {
      if (this.starting === starting) this.starting = null;
    };
    starting.then(clear, (error: unknown) => {
      clear();
      this.outbox = [];
      const reason = `The voice engine failed to start: ${messageOf(error)}`;
      this.log('error', `voice: ${reason}`);
      this.recentCrashes += 1;
      this.lastCrashAt = Date.now();
      for (const [, route] of [...this.routes]) route({ ev: '__exit', crashed: true, reason });
    });
    return starting;
  }

  private restartDelay(): number {
    if (Date.now() - this.lastCrashAt > 30_000) this.recentCrashes = 0;
    if (this.recentCrashes < 2) return 0;
    return Math.min(5_000, 250 * 2 ** (this.recentCrashes - 2));
  }

  private spawn(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('The voice engine was disposed.'));
    const generation = ++this.generation;
    this.ready = false;
    return new Promise<void>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnChild(this.entry, {
          execPath: this.execPath,
          execArgv: [],
          env: engineEnv(process.env),
          serialization: 'advanced',
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      this.child = child;
      const started = Date.now();
      this.log('info', `voice: engine starting (pid ${child.pid ?? '?'}, ${this.threads} threads)`);
      let stderrTail = '';
      const forward = (level: LogLevel) => (chunk: Buffer) => {
        const text = chunk.toString();
        if (level === 'warn') stderrTail = (stderrTail + text).slice(-1500);
        for (const line of text.split('\n')) if (line.trim()) this.log(level, `voice-engine: ${line.trim()}`);
      };
      child.stdout?.on('data', forward('debug'));
      child.stderr?.on('data', forward('warn'));
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('The voice engine did not start in time.'));
        child.kill('SIGKILL');
      }, this.readyTimeoutMs);
      child.on('message', (message: ChildMessage) => {
        if (message?.ev === 'ready') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (this.child !== child) return;
          this.ready = true;
          this.log('info', `voice: engine ready in ${Date.now() - started} ms`);
          const queued = this.outbox.splice(0);
          for (const queuedMessage of queued) this.sendNow(queuedMessage);
          resolve();
          return;
        }
        if (this.child === child) this.route(message);
      });
      child.on('error', (error) => {
        this.log('error', `voice: engine process error: ${error.message}`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        const intentional = this.stopping.delete(child);
        const crashed = !intentional && code !== 0;
        if (!settled) {
          settled = true;
          const detail = stderrTail.trim().split('\n').filter((line) => /error|cannot|not found/i.test(line)).slice(-3).join(' | ');
          reject(new Error(`The voice engine stopped while starting (${signal ?? `exit code ${code}`})${detail ? `: ${detail}` : '.'}`));
        }
        if (this.child !== child || generation !== this.generation) return;
        this.child = null;
        this.ready = false;
        this.warmed = null;
        this.clearIdle();
        const reason = intentional ? 'The voice engine was unloaded.' : `The voice engine stopped (${signal ?? `exit code ${code}`}).`;
        if (crashed) {
          this.recentCrashes += 1;
          this.lastCrashAt = Date.now();
          this.log('error', `voice: ${reason}`);
        } else {
          this.log('info', `voice: ${reason}`);
        }
        for (const [, warm] of this.warms) warm.reject(new Error(reason));
        this.warms.clear();
        for (const [, decode] of this.decodes) decode.reject(new Error(reason));
        this.decodes.clear();
        this.outbox = [];
        for (const [, route] of [...this.routes]) route({ ev: '__exit', crashed, reason });
      });
      this.sendNow({
        op: 'init',
        threads: this.threads,
        dictationDir: this.models.dictationDir,
        ...(this.models.dictationKind && this.models.dictationKind !== 'transducer' ? { dictationKind: this.models.dictationKind } : {}),
        ...(this.models.asrLanguage ? { asrLanguage: this.models.asrLanguage } : {}),
        vadPath: this.models.vadPath,
        hotwordsScore: this.hotwordsScore,
        maxActivePaths: this.maxActivePaths,
        ...(this.models.speakerPath ? { speakerModel: this.models.speakerPath } : {}),
      });
    });
  }

  private route(message: ChildMessage): void {
    if (!message || typeof message !== 'object') return;
    switch (message.ev) {
      case 'warmed': {
        const warm = this.warms.get(message.id);
        this.warms.delete(message.id);
        if (message.error) warm?.reject(new Error(message.error));
        else {
          if (message.loadMs !== undefined) this.log('info', `voice: models loaded in ${message.loadMs} ms`);
          warm?.resolve();
        }
        return;
      }
      case 'decoded': {
        const decode = this.decodes.get(message.id);
        this.decodes.delete(message.id);
        if (message.error) decode?.reject(new Error(message.error));
        else decode?.resolve(message.text ?? '');
        return;
      }
      case 'fatal':
        this.log('error', `voice-engine: ${message.message}`);
        return;
      case 'log':
        this.log(message.level, `voice-engine: ${message.message}`);
        return;
      default: {
        const handler = 'sid' in message ? this.routes.get(message.sid) : undefined;
        handler?.(message);
      }
    }
  }

  private sendNow(message: HostMessage): boolean {
    const child = this.child;
    if (!child || !child.connected) return false;
    try {
      child.send(message);
      return true;
    } catch (error) {
      this.log('warn', `voice: send failed: ${messageOf(error)}`);
      return false;
    }
  }

  /** Send now, or queue until the starting child is ready. */
  post(message: HostMessage): void {
    if (this.ready && this.running) {
      this.sendNow(message);
      return;
    }
    this.outbox.push(message);
    if (!this.starting) void this.start().catch(() => {});
  }

  /** One whole-buffer decode, used by the fallback and crash recovery. */
  async decode(pcm: Int16Array, hotwords: string[]): Promise<string> {
    await this.start();
    const id = ++this.seq;
    const done = new Promise<string>((resolve, reject) => this.decodes.set(id, { resolve, reject }));
    this.post({ op: 'decode', id, pcm, hotwords });
    return done;
  }

  /** Route a listen's messages and keep the engine warm until it is detached. */
  attach(sid: string, route: Route): void {
    this.routes.set(sid, route);
    this.clearIdle();
  }

  detach(sid: string, listen: HostListen): void {
    this.routes.delete(sid);
    this.listens.delete(listen);
    this.armIdle();
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.resident || this.routes.size > 0 || !this.running) return;
    if (!(this.idleMs > 0) || !Number.isFinite(this.idleMs)) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.routes.size === 0 && !this.resident) {
        this.log('info', 'voice: unloading engine after idle');
        void this.stop();
      }
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  /** Stop the child now. Open listens see an exit. */
  stop(): Promise<void> {
    this.clearIdle();
    const child = this.child;
    if (!child || !this.running) return Promise.resolve();
    this.stopping.add(child);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, STOP_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      if (!this.sendNow({ op: 'unload' })) child.kill('SIGTERM');
    });
  }
}

/** One listen, as seen from the host. */
class HostListen {
  readonly sid = randomUUID();
  readonly handle: ListenHandle;
  private readonly host: VoiceEngineHost;
  private readonly onEvent: (e: ListenEvent) => void;
  private readonly hotwords: string[];
  private readonly voiceprint: Voiceprint | undefined;
  private state: 'open' | 'stopping' | 'done' = 'open';
  private crashed = false;
  /** Host copy of the audio, for the fallback and crash recovery. */
  private chunks: Int16Array[] = [];
  private keptSamples = 0;
  /** Absolute sample index of chunks[0][0]. */
  private keptStart = 0;
  private totalSamples = 0;
  private peakRms = 0;
  private readonly finals = new Map<number, { text: string; t1: number }>();
  private stopPromise: Promise<string> | null = null;
  private stopResolve: ((text: string) => void) | null = null;
  private stopReject: ((error: Error) => void) | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: VoiceEngineHost, onEvent: (e: ListenEvent) => void, hotwords: string[], voiceprint?: Voiceprint) {
    this.host = host;
    this.onEvent = onEvent;
    this.hotwords = hotwords;
    this.voiceprint = voiceprint;
    this.handle = {
      accept: (pcm) => this.accept(pcm),
      setPartials: (mode) => {
        if (this.state === 'open' && !this.crashed) this.host.post({ op: 'listen.mode', sid: this.sid, partials: mode });
      },
      stop: () => this.stop(),
      cancel: () => this.cancel(),
    };
  }

  open(): void {
    this.host.attach(this.sid, (message) => this.onMessage(message));
    this.host.post({ op: 'listen.open', sid: this.sid, hotwords: this.hotwords, partialEveryMs: this.host.partialEveryMs, ...(this.voiceprint ? { voiceprint: this.voiceprint } : {}) });
  }

  private emit(event: ListenEvent): void {
    try {
      this.onEvent(event);
    } catch (error) {
      this.host.log('warn', `voice: listen onEvent threw: ${messageOf(error)}`);
    }
  }

  private correct(text: string): string {
    return this.hotwords.length ? correctHotwords(text, this.hotwords) : text;
  }

  accept(pcm: Int16Array): void {
    if (this.state !== 'open') return;
    if (!(pcm instanceof Int16Array) || pcm.length === 0) return;
    const copy = pcm.slice();
    const rms = rmsInt16(copy);
    if (rms > this.peakRms) this.peakRms = rms;
    this.emit({ type: 'level', rms });
    this.keep(copy);
    if (!this.crashed) this.host.post({ op: 'listen.audio', sid: this.sid, pcm: copy });
  }

  private keep(chunk: Int16Array): void {
    this.chunks.push(chunk);
    this.keptSamples += chunk.length;
    this.totalSamples += chunk.length;
    while (this.keptSamples - (this.chunks[0]?.length ?? 0) >= MAX_KEPT_SAMPLES) {
      const dropped = this.chunks.shift();
      if (!dropped) break;
      this.keptSamples -= dropped.length;
      this.keptStart += dropped.length;
    }
  }

  stop(): Promise<string> {
    if (this.stopPromise) return this.stopPromise;
    if (this.state === 'done') return Promise.resolve(this.transcript());
    this.state = 'stopping';
    this.stopPromise = new Promise<string>((resolve, reject) => {
      this.stopResolve = resolve;
      this.stopReject = reject;
    });
    const durationMs = (this.totalSamples / SAMPLE_RATE) * 1000;
    this.stopTimer = setTimeout(() => {
      this.emit({ type: 'error', message: 'The voice engine took too long to finish; using what it heard so far.' });
      this.finish();
    }, STOP_TIMEOUT_BASE_MS + durationMs);
    this.stopTimer.unref?.();
    if (this.crashed) void this.recover();
    else this.host.post({ op: 'listen.stop', sid: this.sid });
    return this.stopPromise;
  }

  cancel(): void {
    if (this.state === 'done') return;
    const wasOpen = !this.crashed;
    this.state = 'done';
    if (wasOpen) this.host.post({ op: 'listen.cancel', sid: this.sid });
    this.chunks = [];
    this.finals.clear();
    this.settle('');
  }

  /** The engine is going away (dispose): end with what was heard. */
  abandon(reason: string): void {
    if (this.state === 'done') return;
    if (this.state === 'stopping') {
      this.finish();
      return;
    }
    this.emit({ type: 'error', message: reason });
    this.state = 'done';
    this.settle(this.transcript());
  }

  private onMessage(message: ChildMessage | ExitInfo): void {
    if (this.state === 'done') return;
    switch (message.ev) {
      case 'listen.speech':
        this.emit({ type: 'speech', utterance: message.utterance, t0: message.t0 });
        return;
      case 'listen.partial':
        this.emit(message.tail ? { type: 'partial', utterance: message.utterance, text: this.correct(message.text), tail: true } : { type: 'partial', utterance: message.utterance, text: this.correct(message.text) });
        return;
      case 'listen.final': {
        const text = this.correct(message.text);
        if (text) this.finals.set(message.utterance, { text, t1: message.t1 });
        // Empty finals too: the listener needs to know the utterance closed.
        this.emit({
          type: 'final',
          utterance: message.utterance,
          text,
          t0: message.t0,
          t1: message.t1,
          ...(message.voice ? { voice: message.voice } : {}),
          ...(message.focused ? { focused: true } : {}),
        });
        return;
      }
      case 'listen.error':
        this.emit({ type: 'error', message: message.message });
        if (message.fatal) this.onEngineLost(message.message);
        return;
      case 'listen.done':
        void this.afterDone(message.heardSpeech);
        return;
      case '__exit':
        this.onEngineLost(message.reason);
        return;
      default:
    }
  }

  private onEngineLost(reason: string): void {
    if (this.crashed) return;
    this.crashed = true;
    this.emit({ type: 'error', message: `${reason} Recovering the rest of this utterance.` });
    if (this.state === 'stopping') void this.recover();
  }

  /** The child finished: decode the whole buffer once if the VAD never fired. */
  private async afterDone(heardSpeech: boolean): Promise<void> {
    if (this.state !== 'stopping') return;
    if (!heardSpeech && this.finals.size === 0 && this.peakRms >= FALLBACK_MIN_RMS && this.keptSamples >= FALLBACK_MIN_SAMPLES) {
      try {
        const started = performance.now();
        const text = await this.decodePieces(concatInt16(this.chunks));
        this.host.log('debug', `voice: the VAD heard no speech; whole-buffer decode in ${Math.round(performance.now() - started)} ms: ${JSON.stringify(text)}`);
        if (text) this.addFinal(text);
      } catch (error) {
        this.emit({ type: 'error', message: `Fallback decode failed: ${messageOf(error)}` });
      }
    }
    this.finish();
  }

  /** After a crash: decode, on a fresh child, the audio after the last final. */
  private async recover(): Promise<void> {
    if (this.state !== 'stopping') return;
    let lastEndMs = 0;
    for (const { t1 } of this.finals.values()) lastEndMs = Math.max(lastEndMs, t1);
    const from = Math.max(0, Math.round((lastEndMs / 1000) * SAMPLE_RATE) - this.keptStart);
    const rest = concatInt16(this.chunks, from);
    if (rest.length >= FALLBACK_MIN_SAMPLES && this.peakRms >= FALLBACK_MIN_RMS) {
      try {
        const text = await this.decodePieces(rest);
        if (text) this.addFinal(text);
      } catch (error) {
        if (this.state !== 'stopping') return;
        if (this.finals.size === 0) {
          this.fail(new Error(`The voice engine stopped and could not recover: ${messageOf(error)}`));
          return;
        }
        this.emit({ type: 'error', message: `Recovery decode failed: ${messageOf(error)}` });
      }
    }
    this.finish();
  }

  private async decodePieces(pcm: Int16Array): Promise<string> {
    const texts: string[] = [];
    for (let at = 0; at < pcm.length; at += DECODE_PIECE_SAMPLES) {
      if (this.state !== 'stopping') break;
      const piece = pcm.subarray(at, Math.min(pcm.length, at + DECODE_PIECE_SAMPLES));
      if (piece.length < FALLBACK_MIN_SAMPLES && texts.length) break;
      const padded = new Int16Array(piece.length + 2 * DECODE_PAD_SAMPLES);
      padded.set(piece, DECODE_PAD_SAMPLES);
      const text = (await this.host.decode(padded, this.hotwords)).trim();
      if (text) texts.push(text);
    }
    return texts.join(' ');
  }

  private addFinal(raw: string): void {
    const text = this.correct(raw);
    if (!text) return;
    const key = Math.max(-1, ...this.finals.keys()) + 1;
    const t1 = (this.totalSamples / SAMPLE_RATE) * 1000;
    this.finals.set(key, { text, t1 });
    this.emit({ type: 'final', utterance: key, text, t0: (this.keptStart / SAMPLE_RATE) * 1000, t1 });
  }

  private transcript(): string {
    return [...this.finals.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, f]) => f.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private finish(): void {
    if (this.state === 'done') return;
    this.state = 'done';
    this.settle(this.transcript());
  }

  private fail(error: Error): void {
    if (this.state === 'done') return;
    this.state = 'done';
    this.chunks = [];
    this.cleanup();
    const reject = this.stopReject;
    this.stopResolve = null;
    this.stopReject = null;
    reject?.(error);
  }

  private settle(text: string): void {
    this.chunks = [];
    this.cleanup();
    const resolve = this.stopResolve;
    this.stopResolve = null;
    this.stopReject = null;
    resolve?.(text);
  }

  private cleanup(): void {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    this.host.detach(this.sid, this);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createVoiceEngine(options: CreateVoiceEngineOptions): VoiceEngineHost {
  return new VoiceEngineHost(options);
}
