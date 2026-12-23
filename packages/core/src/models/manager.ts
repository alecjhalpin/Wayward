// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * ModelManager (PLAN §5.7): resolves the tier's pilot to local weights,
 * runs it in llama-server, keeps the system prefix cached (and persisted),
 * unloads on idle or memory pressure, and can use a configured endpoint.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CoreEvent, CoreStatus, Settings } from '@wayward/protocol';
import type { Pilot, PilotCall } from '../agent/session.ts';
import { chat, type ChatEndpoint, type ChatResponse } from './chat.ts';
import { download, isGguf, remoteFileInfo, sha256File } from './download.ts';
import { LlamaServer, LoadExitError, reapStaleServers } from './llama.ts';
import { findLlamaServer, locateModel, searchRoots, shardFiles, type LocatedModel } from './locate.ts';
import { currentOS } from '../platform.ts';
import { fitsMachine, loadLicenseAllowlist, type ModelSpec, type Profile } from './profiles.ts';

type Log = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;

export interface ModelManagerOptions {
  dataDir: string;
  resourcesDir: string | null;
  profile: Profile;
  /** This Mac's RAM; defaults to os.totalmem(). */
  memBytes?: number;
  settings: () => Settings;
  /** A stored API key by name (Wayward.app sends them); else the environment variable of that name is used. */
  secret?: (ref: string) => string | undefined;
  emit: (event: CoreEvent) => void;
  log: Log;
  /** Sent as `User-Agent` to a configured endpoint, e.g. `Wayward/0.1.0`. */
  userAgent?: string;
}

const hubUrl = (repo: string, file: string, dir?: string) => `https://huggingface.co/${repo}/resolve/main/${dir ? `${dir}/` : ''}${file}`;

const gb = (bytes: number) => (bytes / 1e9).toFixed(1);

/** About 2k tokens that look like a first screen reading: one full GPU batch, with the words windows are made of. */
export function warmUpText(): string {
  const roles = ['button', 'link', 'textfield', 'menuitem', 'tab', 'checkbox', 'row', 'text'];
  const names = ['Close', 'Search', 'Settings', 'New tab', 'Back', 'File', 'Edit', 'Save', 'Open', 'Home', 'Address and search bar', 'Send', 'Cancel', 'Downloads', 'Name', 'Date'];
  return Array.from({ length: 220 }, (_, i) => `#${i + 1} ${roles[i % roles.length]} "${names[(i * 7) % names.length]}"`).join('\n');
}

export class ModelManager {
  private opts: ModelManagerOptions;
  private located: LocatedModel | null = null;
  private server: LlamaServer | null = null;
  private loading: Promise<LlamaServer> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private state: CoreStatus['models'][number]['state'] = 'absent';
  private detail: string | undefined;
  private prefixKey: string | null = null;
  private downloading: AbortController | null = null;
  /** Files of the located model found damaged after a failed load; the next prepare repairs them. */
  private damaged: { spec: ModelSpec; files: string[] } | null = null;
  /** Files already checked against Hugging Face this session (path:size:mtime). */
  private verified = new Set<string>();
  lastError: string | null = null;

  constructor(opts: ModelManagerOptions) {
    this.opts = opts;
    // A model server a crashed core left running holds the model's memory: stop it now,
    // not only when the model next loads (it may never, with an endpoint configured).
    reapStaleServers(this.pidDir(), opts.log);
    this.relocate();
  }

  private pidDir(): string {
    return path.join(this.opts.dataDir, 'cache', 'llama');
  }

  get profile(): Profile {
    return this.opts.profile;
  }

  setProfile(profile: Profile): void {
    if (profile.id === this.opts.profile.id) return;
    this.unload('profile changed');
    this.opts.profile = profile;
    this.damaged = null;
    this.relocate();
  }

  relocate(): void {
    this.located = locateModel(this.fitting(), searchRoots(this.opts.dataDir));
    if (this.located) {
      const allow = loadLicenseAllowlist(this.profilesDir());
      if (!allow.includes(this.located.spec.license.toLowerCase())) {
        this.opts.log('warn', `${this.located.spec.name} has license ${this.located.spec.license}, not on the allowlist; skipping`);
        this.located = null;
      }
    }
    if (!this.server) this.state = this.located ? 'cold' : 'absent';
  }

  /**
   * The candidates to use on this Mac: the profile's best model that fits its
   * memory, in every quant of that model that fits (best first). A smaller
   * model is used only when no quant of the better one fits; free disk space
   * never changes the choice.
   */
  private fitting(): ModelSpec[] {
    const all = this.opts.profile.pilot.candidates;
    const mem = this.opts.memBytes ?? os.totalmem();
    // On a PC adjustForMachine already kept only what fits graphics memory (plus RAM);
    // the Mac's unified-memory rule would wrongly drop a Qwen4 the GPU holds.
    const fit = currentOS() === 'win32' ? all : all.filter((c) => fitsMachine(c, mem, this.opts.profile.pilot.ctx));
    if (!fit.length) return [all.reduce((a, b) => ((b.residentBytes ?? b.approxBytes) < (a.residentBytes ?? a.approxBytes) ? b : a))];
    return fit.filter((c) => c.name === fit[0].name);
  }

  private storeDir(spec: ModelSpec): string {
    return path.join(this.opts.dataDir, 'models', spec.repo.replace('/', '--'));
  }

  /** What to download on this Mac: the best quant that fits its memory. */
  downloadChoice(): { spec: ModelSpec } {
    return { spec: this.fitting()[0] };
  }

  private profilesDir(): string {
    return process.env.WAYWARD_PROFILES_DIR ?? (this.opts.resourcesDir ? path.join(this.opts.resourcesDir, 'profiles') : path.resolve(import.meta.dirname, '../../../../profiles'));
  }

  get model(): LocatedModel | null {
    return this.located;
  }

  status(): CoreStatus['models'] {
    const endpoint = this.opts.settings().endpoint;
    const rows: CoreStatus['models'] = [];
    if (endpoint?.role === 'primary') {
      rows.push({ role: 'pilot', name: `${endpoint.model} @ ${endpoint.url}`, state: 'warm' });
    } else {
      const next = this.located ? null : this.downloadChoice().spec;
      rows.push({
        role: 'pilot',
        name: this.located ? `${this.located.spec.name} ${this.located.spec.quant}${this.located.mmproj ? ' + vision' : ''}` : `${next!.name} ${next!.quant}`,
        state: this.state,
        detail: this.detail ?? this.lastError ?? undefined,
      });
    }
    if (endpoint?.role === 'escalation') rows.push({ role: 'thinker', name: `${endpoint.model} @ ${endpoint.url}`, state: 'warm' });
    return rows;
  }

  private setState(state: CoreStatus['models'][number]['state'], detail?: string): void {
    this.state = state;
    this.detail = detail;
    const phase = state === 'warm' ? 'ready' : state === 'loading' || state === 'downloading' ? 'loading' : state === 'error' ? 'error' : 'unloaded';
    this.opts.emit({ type: 'model.progress', role: 'pilot', phase, detail });
  }

  /**
   * Repairs damaged weights by downloading the same files again, or downloads
   * the candidate that fits this Mac if nothing usable is on disk.
   */
  async prepare(): Promise<void> {
    if (this.opts.settings().endpoint?.role === 'primary') return;
    if (this.damaged) {
      const { spec, files } = this.damaged;
      // Only Wayward's own copies are deleted; a damaged copy elsewhere (LM
      // Studio, the HF cache) is left alone and Wayward's store, searched
      // first, gets a fresh one.
      for (const file of files) if (file.startsWith(this.storeDir(spec) + path.sep)) fs.rmSync(file, { force: true });
      this.opts.log('info', `re-downloading ${spec.name} ${spec.quant}: ${files.map((f) => path.basename(f)).join(', ')}`);
      await this.downloadSpec(spec);
      this.damaged = null;
      this.verified.clear();
      this.relocate();
      return;
    }
    this.relocate();
    if (this.located) return;
    await this.downloadSpec(this.downloadChoice().spec);
    this.relocate();
  }

  /**
   * After llama-server quit while loading: checks each file of the located
   * model (GGUF header, then size and sha256 against Hugging Face). Returns the
   * damaged files with why, or an empty list if they look intact.
   */
  private async checkFiles(located: LocatedModel, signal?: AbortSignal): Promise<{ file: string; why: string }[]> {
    const { spec } = located;
    const dir = path.dirname(located.model);
    const files: { file: string; repo: string }[] = shardFiles(spec.file).map((f) => ({ file: path.join(dir, f), repo: spec.repo }));
    if (located.mmproj && spec.mmproj) files.push({ file: located.mmproj, repo: spec.mmproj.repo });
    const bad: { file: string; why: string }[] = [];
    for (const { file, repo } of files) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        bad.push({ file, why: 'missing' });
        continue;
      }
      const key = `${file}:${stat.size}:${stat.mtimeMs}`;
      if (this.verified.has(key)) continue;
      if (!isGguf(file)) {
        bad.push({ file, why: 'not a GGUF file' });
        continue;
      }
      const remote = await remoteFileInfo(hubUrl(repo, path.basename(file), repo === spec.repo ? spec.dir : undefined), signal);
      if (!remote) continue; // offline or not on the Hub: can't tell
      if (remote.size && remote.size !== stat.size) {
        bad.push({ file, why: `${gb(stat.size)} GB on disk, ${gb(remote.size)} GB expected` });
        continue;
      }
      if (remote.sha256) {
        this.setState('loading', `Checking ${path.basename(file)}…`);
        if ((await sha256File(file)) !== remote.sha256) {
          bad.push({ file, why: 'checksum mismatch' });
          continue;
        }
      }
      this.verified.add(key);
    }
    return bad;
  }

  private async downloadSpec(spec: ModelSpec): Promise<void> {
    if (this.downloading) return;
    this.downloading = new AbortController();
    const dir = this.storeDir(spec);
    try {
      const files = [...shardFiles(spec.file).map((file) => ({ file, url: hubUrl(spec.repo, file, spec.dir) })), ...(spec.mmproj ? [{ file: spec.mmproj.file, url: hubUrl(spec.mmproj.repo, spec.mmproj.file) }] : [])];
      for (const { file, url } of files) {
        const dest = path.join(dir, file);
        if (fs.existsSync(dest)) continue;
        this.setState('downloading', `${file} 0%`);
        const remote = await remoteFileInfo(url, this.downloading.signal);
        await download({
          url,
          dest,
          sha256: remote?.sha256 ?? undefined,
          minFreeBytes: spec.approxBytes + 2 * 2 ** 30,
          signal: this.downloading.signal,
          onProgress: (done, total) => this.setState('downloading', `${file} ${total ? Math.floor((done / total) * 100) : 0}%`),
          onVerify: () => this.setState('downloading', `${file} checking…`),
        });
      }
      this.setState('cold');
    } catch (error) {
      this.setState('error', `download failed: ${(error as Error).message}`);
      throw error;
    } finally {
      this.downloading = null;
    }
  }

  cancelDownload(): void {
    this.downloading?.abort();
  }

  private async ensureServer(signal?: AbortSignal): Promise<LlamaServer> {
    if (this.server?.running) {
      this.touch();
      return this.server;
    }
    if (this.loading) return this.loading;
    this.loading = (async () => {
      if (!this.located) this.relocate();
      const located = this.located;
      if (!located) throw new Error(`no local weights for ${this.downloadChoice().spec.name}; run "wayward models prepare"`);
      const binary = findLlamaServer(this.opts.resourcesDir);
      if (!binary) throw new Error('llama-server not found');
      this.setState('loading', `Loading ${located.spec.name}`);
      const p = this.opts.profile.pilot;
      const server = new LlamaServer({
        binary,
        model: located.model,
        mmproj: located.mmproj,
        ctx: p.ctx,
        kvType: p.kvType,
        maxImageTokens: p.maxImageTokens,
        // Windows: llama.cpp places layers itself, keeping experts in RAM when graphics memory runs short.
        fitTargetMiB: currentOS() === 'win32' ? 1536 : undefined,
        slotDir: path.join(this.opts.dataDir, 'cache', 'slots'),
        logFile: path.join(this.opts.dataDir, 'logs', 'llama-pilot.log'),
        pidDir: this.pidDir(),
        alias: 'pilot',
        log: this.opts.log,
      });
      server.onExit((code) => {
        if (this.server === server) {
          this.server = null;
          if (code !== 0 && code !== null) this.opts.log('warn', `llama-server exited with ${code}`);
          this.setState(this.located ? 'cold' : 'absent');
        }
      });
      try {
        await server.start(signal);
      } catch (error) {
        if (!(error instanceof LoadExitError) || signal?.aborted) throw error;
        // Damaged weights (a cut-off download, a bad copy) are repaired with
        // the same files; anything else is reported as llama.cpp's reason.
        this.setState('loading', `Checking ${located.spec.name} files…`);
        const bad = await this.checkFiles(located, signal);
        if (!bad.length) throw new Error(`llama.cpp could not load ${located.spec.name} ${located.spec.quant}: ${error.message}`);
        this.damaged = { spec: located.spec, files: bad.map((b) => b.file) };
        throw new Error(`${bad.map((b) => `${path.basename(b.file)} is damaged (${b.why})`).join('; ')}. Try Again downloads ${bad.length === 1 ? 'it' : 'them'} again.`);
      }
      this.server = server;
      this.lastError = null;
      this.setState('warm', `${located.spec.name} ready in ${(server.loadMs / 1000).toFixed(1)} s`);
      this.touch();
      return server;
    })();
    try {
      return await this.loading;
    } catch (error) {
      this.lastError = (error as Error).message;
      this.setState('error', this.lastError);
      throw error;
    } finally {
      this.loading = null;
    }
  }

  /** Resets the idle-unload timer (PLAN §3.3 residency). */
  touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const minutes = this.opts.profile.pilot.idleUnloadMin;
    if (minutes == null) return;
    this.idleTimer = setTimeout(() => this.unload('idle'), minutes * 60_000);
    this.idleTimer.unref();
  }

  unload(reason: string): void {
    if (!this.server) return;
    this.opts.log('info', `unloading pilot (${reason})`);
    const s = this.server;
    this.server = null;
    s.stop();
    this.setState(this.located ? 'cold' : 'absent', `unloaded (${reason})`);
  }

  onMemoryPressure(level: 'normal' | 'warning' | 'critical', busy: boolean): void {
    if (level === 'critical' && !busy) this.unload('memory pressure');
  }

  /**
   * Loads the model and caches the system prefix: restores a saved slot if one
   * exists for this exact prefix, else prefills and saves it.
   */
  async prewarm(systemText: string, signal?: AbortSignal): Promise<void> {
    if (this.opts.settings().endpoint?.role === 'primary') return;
    const server = await this.ensureServer(signal);
    const key = `sys-${crypto.createHash('sha256').update(`${this.located?.model}\n${systemText}`).digest('hex').slice(0, 16)}.bin`;
    if (this.prefixKey === key) return;
    if (await server.restoreSlot(key)) {
      this.prefixKey = key;
      this.opts.log('info', 'restored cached system prefix');
      await this.warmUp(server, systemText, signal);
      return;
    }
    const t = performance.now();
    await chat(server.endpoint, { messages: [{ role: 'system', content: systemText }, { role: 'user', content: 'ready' }], maxTokens: 1, signal });
    this.opts.log('info', `prefilled system prefix in ${Math.round(performance.now() - t)} ms`);
    if (await server.saveSlot(key)) this.prefixKey = key;
    await this.warmUp(server, systemText, signal);
  }

  /**
   * PC only: run one screen-sized prompt right after the load. A restored prefix
   * evaluates nothing, so the first real request paid the one-time costs itself
   * (GPU setup for a full batch, token tables read from disk): 10–28 s measured
   * on an RTX 4090. Here they are paid while the app still says it is loading.
   * Skipped on the Mac, where 2k tokens of prefill cost more than they save.
   */
  private async warmUp(server: LlamaServer, systemText: string, signal?: AbortSignal): Promise<void> {
    if (currentOS() !== 'win32' || this.server !== server) return;
    const ready = this.detail;
    this.setState('loading', 'Warming up');
    const t = performance.now();
    try {
      await chat(server.endpoint, { messages: [{ role: 'system', content: systemText }, { role: 'user', content: warmUpText() }], maxTokens: 4, signal });
      this.opts.log('info', `warmed up in ${Math.round(performance.now() - t)} ms`);
    } catch (error) {
      this.opts.log('debug', `warm-up: ${(error as Error).message}`);
    } finally {
      if (this.server === server) this.setState('warm', ready);
    }
  }

  get vision(): boolean {
    const endpoint = this.opts.settings().endpoint;
    if (endpoint?.role === 'primary') return endpoint.vision === true;
    return !!this.located?.mmproj;
  }

  private endpointFor(role: 'primary' | 'escalation'): ChatEndpoint | null {
    const e = this.opts.settings().endpoint;
    if (!e || e.role !== role) return null;
    return { url: e.url, model: e.model, apiKey: e.apiKeyRef ? (this.opts.secret?.(e.apiKeyRef) ?? process.env[e.apiKeyRef]) : undefined, llamaExtensions: false, userAgent: this.opts.userAgent };
  }

  /** The Pilot the agent loop uses. Loads lazily; restarts a crashed server once. */
  pilot(): Pilot {
    const self = this;
    return {
      get vision() {
        return self.vision;
      },
      async complete(call: PilotCall): Promise<ChatResponse> {
        const escalation = call.thinking ? self.endpointFor('escalation') : null;
        const primary = self.endpointFor('primary');
        if (escalation || primary) {
          return chat((escalation ?? primary)!, { ...call, grammar: undefined, thinking: false });
        }
        for (let attempt = 0; ; attempt++) {
          const server = await self.ensureServer(call.signal);
          try {
            const r = await chat(server.endpoint, call);
            self.touch();
            return r;
          } catch (error) {
            if (attempt === 0 && !server.running && !call.signal.aborted) {
              self.opts.log('warn', `pilot crashed (${(error as Error).message}); restarting`);
              self.prefixKey = null;
              continue;
            }
            throw error;
          }
        }
      },
    };
  }

  /** Prefill and decode speed for the tier table and calibration (§3.2). */
  async calibrate(signal?: AbortSignal): Promise<{ prefillTokPerSec: number; decodeTokPerSec: number; loadMs: number }> {
    const server = await this.ensureServer(signal);
    const filler = Array.from({ length: 220 }, (_, i) => `#${i} button "Item ${i}" enabled`).join('\n');
    const r = await chat(server.endpoint, {
      messages: [{ role: 'user', content: `${crypto.randomUUID()}\n${filler}\nCount to forty in words, separated by spaces.` }],
      maxTokens: 64,
      signal,
    });
    return {
      prefillTokPerSec: r.timings.promptMs ? Math.round((r.timings.promptEvaluated / r.timings.promptMs) * 1000) : 0,
      decodeTokPerSec: r.timings.predictedMs ? Math.round((r.timings.predictedTokens / r.timings.predictedMs) * 1000) : 0,
      loadMs: Math.round(server.loadMs),
    };
  }

  shutdown(): void {
    this.cancelDownload();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.server?.stop();
    this.server = null;
  }
}
