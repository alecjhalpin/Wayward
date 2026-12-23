// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * A scripted wayward-core for developing and demoing the UI without models or
 * the driver (`--mock-core` or WAYWARD_MOCK_CORE=1). It speaks the real
 * CoreCommand/CoreEvent contract and plays realistic sequences:
 *
 *   voice: listening with partials and real audio levels → transcribing → final
 *   tasks: thinking → acting (cursor glides, highlights, steps) → done
 *   "email"/"send"/"delete" → irreversible confirm card (explicit approval)
 *   "rename"/"move"/"files" → notable confirm card (countdown auto-proceeds)
 *   "which"/"dana"/"ask"    → an ask, answered in the HUD
 *   "pause"/"take over"     → paused until task.resume
 *   "fail"/"export"         → a failed step and an honest failure summary
 *
 * Onboarding works too: permissions flip to granted after a request, models
 * "prepare" with progress, calibration returns numbers for this Mac.
 */

import os from 'node:os';

import type {
  CalibrationResult,
  ConfirmRequest,
  CoreCommand,
  CoreEvent,
  CoreStatus,
  RiskClass,
  Settings,
  StepReport,
  TaskPhase,
  TierId,
} from '@wayward/protocol';
import { DEFAULT_SETTINGS } from '@wayward/protocol';

import { tierFromMemory } from '../shared/ipc.ts';
import type { CoreLink, CoreLinkStatus } from './core-link.ts';
import { scoped } from './log.ts';

const log = scoped('mock-core');

export interface MockArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

const PHRASES = [
  'open notes and start a shopping list with milk eggs and coffee',
  'email the q4 report to dana',
  'rename the photos in my trip folder by date',
  'send a message to dana saying i am running late',
  'export this page as a pdf',
];

const PROFILE_MODELS: Record<TierId, { role: string; name: string }[]> = {
  compact: [
    { role: 'stt', name: 'Parakeet TDT 0.6B v2' },
    { role: 'vad', name: 'Silero VAD' },
    { role: 'pilot', name: 'Qwen3.5 9B VL · Q4' },
  ],
  standard: [
    { role: 'stt', name: 'Parakeet TDT 0.6B v2' },
    { role: 'vad', name: 'Silero VAD' },
    { role: 'pilot', name: 'Qwen3.5 9B VL · Q4' },
    { role: 'grounder', name: 'Holo 3.1 4B · Q4' },
  ],
  pro: [
    { role: 'stt', name: 'Parakeet TDT 0.6B v2' },
    { role: 'vad', name: 'Silero VAD' },
    { role: 'pilot', name: 'Qwen3.6 35B-A3B · Q4' },
  ],
  max: [
    { role: 'stt', name: 'Parakeet TDT 0.6B v2' },
    { role: 'vad', name: 'Silero VAD' },
    { role: 'pilot', name: 'Qwen3.6 35B-A3B · Q6' },
    { role: 'grounder', name: 'GUI-Owl 1.5 8B · Q8' },
    { role: 'thinker', name: 'Qwen3.8 27B · Q4' },
  ],
};

class Stopped extends Error {}

export class MockCore implements CoreLink {
  readonly mock = true;
  private listeners: ((e: CoreEvent) => void)[] = [];
  private statusListeners: ((s: CoreLinkStatus) => void)[] = [];
  private settings: Settings;
  private core: CoreStatus;
  private taskSeq = 0;
  private phraseSeq = 0;
  private run: { taskId: string; abort: boolean } | null = null;
  private voice: { taskId: string; started: number; frames: number; partialTimer: NodeJS.Timeout | null; words: string[]; shown: number; lastLevelAt: number } | null = null;
  private waiters = new Map<string, (value: string | boolean) => void>();
  /** Countdown cards: hold (true) or let run again (false). */
  private holds = new Map<string, (on: boolean) => void>();
  private paused: (() => void) | null = null;
  /** Onboarding practice (`voice.hold`): report what was said, run nothing. */
  private hold = false;
  private readonly area: () => MockArea;

  constructor(area: () => MockArea, opts: { onboarded?: boolean } = {}) {
    this.area = area;
    this.settings = { ...DEFAULT_SETTINGS, onboarded: opts.onboarded ?? false };
    const tier = tierFromMemory(os.totalmem());
    const granted = !!opts.onboarded;
    this.core = {
      driver: process.env.WAYWARD_MOCK_DRIVER === 'missing' ? 'missing' : 'connected',
      permissions: { accessibility: granted, screenRecording: granted, inputMonitoring: false },
      microphone: 'unknown',
      tier,
      profile: tier,
      models: PROFILE_MODELS[tier].map((m) => ({ ...m, state: granted ? 'warm' : 'absent' })),
      voice: 'ready',
      task: null,
    };
  }

  onEvent(listener: (e: CoreEvent) => void): void {
    this.listeners.push(listener);
  }

  onStatus(listener: (s: CoreLinkStatus) => void): void {
    this.statusListeners.push(listener);
  }

  status(): CoreLinkStatus {
    return { state: 'mock', attempt: 0 };
  }

  start(): void {
    for (const l of this.statusListeners) l(this.status());
    // A real core is sent \`init\` by CoreHost; the mock announces itself.
    setTimeout(() => {
      this.emit({ type: 'ready', status: this.snapshot() });
      this.emit({ type: 'settings', settings: { ...this.settings } });
    }, 250);
  }

  restart(): void {
    this.emit({ type: 'ready', status: this.snapshot() });
  }

  async stop(): Promise<void> {
    this.abortRun();
  }

  private emit(event: CoreEvent): void {
    for (const l of this.listeners) l(event);
  }

  private snapshot(): CoreStatus {
    return structuredClone(this.core);
  }

  private pushStatus(): void {
    this.emit({ type: 'status', status: this.snapshot() });
  }

  send(cmd: CoreCommand): void {
    switch (cmd.type) {
      case 'init':
        setTimeout(() => {
          this.emit({ type: 'ready', status: this.snapshot() });
          this.emit({ type: 'settings', settings: { ...this.settings } });
        }, 250);
        return;
      case 'settings.get':
        this.emit({ type: 'settings', settings: { ...this.settings } });
        return;
      case 'settings.set':
        this.settings = { ...this.settings, ...cmd.patch };
        this.emit({ type: 'settings', settings: { ...this.settings } });
        return;
      case 'status.get':
        this.pushStatus();
        return;
      case 'models.prepare':
        void this.prepareModels();
        return;
      case 'permissions.request':
        if (cmd.kind === 'microphone') return;
        {
          const kind = cmd.kind;
          setTimeout(() => {
            if (this.core.permissions) this.core.permissions[kind] = true;
            this.pushStatus();
          }, 1400);
        }
        return;
      case 'permissions.reset': {
        // Like the real driver: the grant is gone, the driver restarts, then the prompt is answered.
        const kind = cmd.kind;
        if (this.core.permissions) this.core.permissions[kind] = false;
        this.core.driver = 'connecting';
        this.pushStatus();
        setTimeout(() => {
          this.core.driver = 'connected';
          if (this.core.permissions) this.core.permissions[kind] = true;
          this.pushStatus();
        }, 1600);
        return;
      }
      case 'driver.install':
        this.core.driver = 'connecting';
        this.pushStatus();
        setTimeout(() => {
          this.core.driver = 'connected';
          this.pushStatus();
        }, 1200);
        return;
      case 'calibrate':
        setTimeout(() => this.emit({ type: 'calibration', result: this.calibration() }), 2200);
        return;
      case 'voice.begin':
        this.voiceBegin();
        return;
      case 'voice.audio':
        this.voiceAudio(cmd.pcm);
        return;
      case 'voice.end':
        this.voiceEnd();
        return;
      case 'voice.cancel':
        this.voiceCancel();
        return;
      case 'voice.hold':
        this.hold = cmd.on;
        return;
      case 'a11y.screenReader':
      case 'a11y.announce':
        return;
      case 'task.start':
        this.startTask(cmd.text);
        return;
      case 'task.stop':
        this.stopTask();
        return;
      case 'task.resume': {
        const resume = this.paused;
        this.paused = null;
        resume?.();
        return;
      }
      case 'task.answer':
        this.resolve('ask', cmd.text);
        return;
      case 'confirm.reply':
        this.resolve(`confirm:${cmd.confirmId}`, cmd.approve);
        return;
      case 'confirm.hold':
        this.holds.get(cmd.confirmId)?.(cmd.on);
        return;
      case 'shutdown':
        this.abortRun();
        return;
      default:
        return;
    }
  }

  // ── Models, calibration ──────────────────────────────────────────────────

  private async prepareModels(): Promise<void> {
    for (const model of this.core.models) {
      if (model.state === 'warm') continue;
      model.state = 'downloading';
      for (let pct = 0; pct <= 100; pct += 20) {
        model.detail = `${pct}%`;
        this.emit({ type: 'model.progress', role: model.role, phase: 'loading', detail: `Downloading ${model.name} · ${pct}%` });
        this.pushStatus();
        await sleep(260);
      }
      model.state = 'loading';
      model.detail = undefined;
      this.emit({ type: 'model.progress', role: model.role, phase: 'loading', detail: `Loading ${model.name}` });
      this.pushStatus();
      await sleep(400);
      model.state = 'warm';
      this.emit({ type: 'model.progress', role: model.role, phase: 'ready', detail: model.name });
      this.pushStatus();
    }
  }

  private calibration(): CalibrationResult {
    const mem = os.totalmem();
    const cpu = os.cpus()[0]?.model ?? 'Apple Silicon';
    const tier = tierFromMemory(mem);
    const scale = { compact: 1, standard: 1.6, pro: 2.6, max: 3.8 }[tier];
    return { tier, prefillTokPerSec: Math.round(170 * scale), decodeTokPerSec: Math.round(24 * scale), chip: cpu, memBytes: mem };
  }

  // ── Voice ────────────────────────────────────────────────────────────────

  private nextPhrase(): string {
    const fixed = process.env.WAYWARD_MOCK_PHRASE;
    if (fixed) return fixed;
    const phrase = PHRASES[this.phraseSeq % PHRASES.length]!;
    this.phraseSeq += 1;
    return phrase;
  }

  private voiceBegin(): void {
    if (this.run) {
      // Speaking during a task answers an open question, like real core.
    }
    const taskId = this.newTaskId();
    // Practising: say the practice line (WAYWARD_MOCK_PHRASE still wins, to try a wrong one).
    const words = (this.hold && !process.env.WAYWARD_MOCK_PHRASE ? 'open TextEdit and type hello from Wayward' : this.nextPhrase()).split(' ');
    this.voice = { taskId, started: Date.now(), frames: 0, partialTimer: null, words, shown: 0, lastLevelAt: 0 };
    this.phase(taskId, 'listening');
    const v = this.voice;
    v.partialTimer = setInterval(() => {
      if (v.shown < v.words.length && Date.now() - v.started > 350) {
        v.shown += 1;
        this.emit({ type: 'voice.partial', text: v.words.slice(0, v.shown).join(' ') });
      }
    }, 230);
  }

  private voiceAudio(pcm: Int16Array): void {
    const v = this.voice;
    if (!v) return;
    v.frames += 1;
    const now = Date.now();
    if (now - v.lastLevelAt < 30) return;
    v.lastLevelAt = now;
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const s = pcm[i]! / 32768;
      sum += s * s;
    }
    this.emit({ type: 'voice.level', rms: Math.sqrt(sum / Math.max(1, pcm.length)) });
  }

  private voiceEnd(): void {
    const v = this.voice;
    if (!v) return;
    if (v.partialTimer) clearInterval(v.partialTimer);
    this.voice = null;
    const text = v.words.join(' ');
    this.phase(v.taskId, 'transcribing');
    setTimeout(() => {
      this.emit({ type: 'voice.final', text });
      if (this.waiters.has('ask')) {
        this.resolve('ask', text);
        return;
      }
      if (this.hold && !this.run) {
        this.phase(v.taskId, 'idle');
        return;
      }
      this.startTask(text, v.taskId);
    }, 450);
  }

  private voiceCancel(): void {
    const v = this.voice;
    if (!v) return;
    if (v.partialTimer) clearInterval(v.partialTimer);
    this.voice = null;
    this.phase(v.taskId, 'idle');
  }

  // ── Tasks ────────────────────────────────────────────────────────────────

  private newTaskId(): string {
    this.taskSeq += 1;
    return `mock-${Date.now().toString(36)}-${this.taskSeq}`;
  }

  private phase(taskId: string, phase: TaskPhase, detail?: string): void {
    this.core.task = phase === 'idle' || phase === 'done' || phase === 'failed' || phase === 'stopped' ? null : { taskId, phase, request: this.core.task?.request ?? '' };
    this.emit({ type: 'task.phase', taskId, phase, ...(detail ? { detail } : {}) });
  }

  private resolve(key: string, value: string | boolean): void {
    const waiter = this.waiters.get(key);
    if (!waiter) return;
    this.waiters.delete(key);
    waiter(value);
  }

  private abortRun(): void {
    if (this.run) this.run.abort = true;
    for (const [key, waiter] of this.waiters) {
      this.waiters.delete(key);
      waiter(false);
    }
    const resume = this.paused;
    this.paused = null;
    resume?.();
  }

  private stopTask(): void {
    if (this.voice) {
      this.voiceCancel();
      return;
    }
    const run = this.run;
    if (!run) return;
    const pendingConfirm = [...this.waiters.keys()].find((k) => k.startsWith('confirm:'));
    if (pendingConfirm) {
      this.emit({ type: 'confirm.closed', confirmId: pendingConfirm.slice(8), approved: false, reason: 'stopped' });
    }
    this.abortRun();
  }

  private startTask(text: string, existingId?: string): void {
    if (this.run) this.abortRun();
    const taskId = existingId ?? this.newTaskId();
    const run = { taskId, abort: false };
    this.run = run;
    this.core.task = { taskId, phase: 'thinking', request: text };
    this.emit({ type: 'task.request', taskId, text });
    void this.play(run, text).finally(() => {
      if (this.run === run) this.run = null;
    });
  }

  private async play(run: { taskId: string; abort: boolean }, request: string): Promise<void> {
    const started = Date.now();
    const lower = request.toLowerCase();
    let steps = 0;
    const a = this.area();
    const at = (fx: number, fy: number) => ({ x: Math.round(a.x + a.width * fx), y: Math.round(a.y + a.height * fy) });

    const check = () => {
      if (run.abort) throw new Stopped();
    };
    const wait = async (ms: number) => {
      await sleep(ms);
      check();
    };
    const step = async (action: string, opts: { risk?: RiskClass; outcome?: StepReport['outcome']; detail?: string; ms?: number; target?: { x: number; y: number }; label?: string; click?: boolean; highlight?: [number, number, number, number]; phaseDetail?: string } = {}) => {
      if (opts.phaseDetail) this.phase(run.taskId, 'acting', opts.phaseDetail);
      if (opts.highlight) this.emit({ type: 'overlay.highlight', rect: opts.highlight, label: opts.label, ttlMs: 1600 });
      if (opts.target) {
        this.emit({ type: 'overlay.cursor', x: opts.target.x, y: opts.target.y, label: opts.label });
        await wait(520);
        if (opts.click) this.emit({ type: 'overlay.cursor', x: opts.target.x, y: opts.target.y, label: opts.label, click: true });
      }
      const ms = opts.ms ?? 300 + Math.round(Math.random() * 500);
      await wait(Math.min(ms, 700));
      steps += 1;
      this.emit({
        type: 'task.step',
        taskId: run.taskId,
        step: { index: steps, action, risk: opts.risk ?? 'local', outcome: opts.outcome ?? 'ok', ms, ...(opts.detail ? { detail: opts.detail } : {}) },
      });
    };
    const rect = (fx: number, fy: number, w: number, h: number): [number, number, number, number] => {
      const p = at(fx, fy);
      return [p.x - w / 2, p.y - h / 2, w, h];
    };
    const confirm = async (c: Omit<ConfirmRequest, 'confirmId' | 'taskId' | 'request'>): Promise<boolean> => {
      const confirmId = `c-${Date.now().toString(36)}`;
      this.phase(run.taskId, 'confirming', c.title);
      const req: ConfirmRequest = { ...c, confirmId, taskId: run.taskId, request };
      const answer = new Promise<boolean>((resolve) => {
        this.waiters.set(`confirm:${confirmId}`, (v) => resolve(v === true));
      });
      this.emit({ type: 'confirm.request', confirm: req });
      let reason: 'user' | 'countdown' = 'user';
      let approved: boolean;
      if (c.countdownSec) {
        // Like core: the countdown stops while the pointer is on the card.
        const timer = new Promise<boolean>((resolve) => {
          let left = c.countdownSec! * 1000;
          let endsAt = Date.now() + left;
          const go = () => {
            reason = 'countdown';
            resolve(true);
          };
          let t: NodeJS.Timeout | null = setTimeout(go, left);
          this.holds.set(confirmId, (on) => {
            if (on && t) {
              clearTimeout(t);
              t = null;
              left = Math.max(0, endsAt - Date.now());
            } else if (!on && !t) {
              left = Math.max(1500, left);
              endsAt = Date.now() + left;
              t = setTimeout(go, left);
            }
          });
        });
        approved = await Promise.race([answer, timer]);
        this.holds.get(confirmId)?.(true);
        this.holds.delete(confirmId);
        this.waiters.delete(`confirm:${confirmId}`);
      } else {
        approved = await answer;
      }
      check();
      this.emit({ type: 'confirm.closed', confirmId, approved, reason });
      return approved;
    };
    const finish = (ok: boolean, summary: string) => {
      this.emit({ type: 'overlay.clear' });
      this.emit({ type: 'task.done', taskId: run.taskId, ok, summary, steps, elapsedMs: Date.now() - started });
      this.phase(run.taskId, ok ? 'done' : 'failed');
      if (this.settings.speakResults) this.emit({ type: 'speak', text: summary });
    };

    try {
      this.phase(run.taskId, 'thinking');
      await wait(900);

      if (/\b(which|dana|ask|message)\b/.test(lower) && !/email|report/.test(lower)) {
        await step('open_app "com.apple.MobileSMS"', { phaseDetail: 'Opening Messages', target: at(0.5, 0.97), label: 'Messages', click: true });
        await step('find "Dana"', { phaseDetail: 'Looking for Dana', ms: 180 });
        const answer = new Promise<string>((resolve) => this.waiters.set('ask', (v) => resolve(String(v))));
        this.phase(run.taskId, 'acting', 'Waiting for your answer');
        this.emit({ type: 'task.ask', taskId: run.taskId, question: 'Which Dana: Dana Ruiz or Dana Lee?' });
        const who = (await answer).trim() || 'Dana Ruiz';
        check();
        const name = /lee/i.test(who) ? 'Dana Lee' : 'Dana Ruiz';
        await step(`press #31`, { detail: name, phaseDetail: `Opening the chat with ${name}`, target: at(0.18, 0.32), label: name, click: true, highlight: rect(0.18, 0.32, 260, 52) });
        await step('set #44 "Running about 10 minutes late, sorry!"', { detail: 'Message', phaseDetail: 'Writing the message', target: at(0.6, 0.9), label: 'Message', click: true, highlight: rect(0.6, 0.9, 700, 40) });
        const ok = await confirm({
          risk: 'irreversible',
          title: `Send message to ${name}`,
          facts: [
            { label: 'To', value: name },
            { label: 'Message', value: 'Running about 10 minutes late, sorry!' },
            { label: 'App', value: 'Messages' },
          ],
          verb: 'send',
          countdownSec: null,
          app: { pid: 0, bundleId: 'com.apple.MobileSMS', name: 'Messages', active: true, hidden: false },
        });
        if (!ok) return finish(false, `Didn’t send it. The message to ${name} is still in the box.`);
        await step('key return', { risk: 'irreversible', phaseDetail: 'Sending', ms: 120 });
        return finish(true, `Told ${name} you’re running about 10 minutes late.`);
      }

      if (/\b(email|mail|send|delete|trash)\b/.test(lower)) {
        await step('open_app "com.apple.mail"', { outcome: 'fastpath', phaseDetail: 'Opening Mail', target: at(0.42, 0.97), label: 'Mail', click: true, ms: 140 });
        await step('key cmd+n', { phaseDetail: 'Starting a new email', ms: 90 });
        await step('set #12 "dana.ruiz@example.com"', { detail: 'To', phaseDetail: 'Adding Dana Ruiz', target: at(0.45, 0.22), label: 'To', click: true, highlight: rect(0.45, 0.22, 520, 30) });
        await step('set #14 "Q4 report"', { detail: 'Subject', phaseDetail: 'Writing the subject', target: at(0.45, 0.28), label: 'Subject', click: true, highlight: rect(0.45, 0.28, 520, 30) });
        await step('menu "File > Attach Files…"', { phaseDetail: 'Attaching Q4 Report.pdf', ms: 610 });
        await step('press #61', { detail: 'Q4 Report.pdf', target: at(0.55, 0.55), label: 'Q4 Report.pdf', click: true, highlight: rect(0.55, 0.55, 220, 120) });
        const ok = await confirm({
          risk: 'irreversible',
          title: 'Send email to Dana Ruiz',
          facts: [
            { label: 'To', value: 'Dana Ruiz <dana.ruiz@example.com>' },
            { label: 'Subject', value: 'Q4 report' },
            { label: 'Attachment', value: 'Q4 Report.pdf · 2.4 MB' },
          ],
          verb: 'send',
          countdownSec: null,
          app: { pid: 0, bundleId: 'com.apple.mail', name: 'Mail', active: true, hidden: false },
        });
        if (!ok) return finish(false, 'Didn’t send the email. The draft is still open in Mail.');
        await step('press #88', { risk: 'irreversible', detail: 'Send', phaseDetail: 'Sending', target: at(0.2, 0.12), label: 'Send', click: true, highlight: rect(0.2, 0.12, 64, 28) });
        return finish(true, 'Sent the Q4 report to Dana Ruiz.');
      }

      if (/\b(rename|move|files|photos|folder)\b/.test(lower)) {
        await step('open_app "com.apple.finder"', { outcome: 'fastpath', phaseDetail: 'Opening Finder', target: at(0.05, 0.97), label: 'Finder', click: true, ms: 120 });
        await step('open_url "file:///Users/me/Pictures/Trip"', { phaseDetail: 'Opening the Trip folder', ms: 260 });
        await step('key cmd+a', { phaseDetail: 'Selecting 24 photos', ms: 80 });
        const ok = await confirm({
          risk: 'notable',
          title: 'Rename 24 photos by date',
          facts: [
            { label: 'Folder', value: '~/Pictures/Trip' },
            { label: 'Files', value: '24 photos' },
            { label: 'New names', value: 'trip-2026-08-03-01.heic …' },
          ],
          verb: 'rename',
          countdownSec: 6,
          app: { pid: 0, bundleId: 'com.apple.finder', name: 'Finder', active: true, hidden: false },
        });
        if (!ok) return finish(false, 'Left the photos as they were.');
        await step('script "finder.rename_sequence" folder="~/Pictures/Trip" pattern="trip-{date}-{nn}"', { risk: 'notable', phaseDetail: 'Renaming 24 photos', ms: 940 });
        return finish(true, 'Renamed 24 photos in Trip by the date they were taken.');
      }

      if (/\b(fail|export|pdf)\b/.test(lower)) {
        await step('key cmd+p', { phaseDetail: 'Opening the print dialog', ms: 110 });
        await step('find "PDF"', { phaseDetail: 'Looking for the PDF menu', ms: 420 });
        await step('click "PDF dropdown"', { outcome: 'failed', detail: 'No PDF menu in this dialog', phaseDetail: 'Clicking the PDF menu', target: at(0.3, 0.7), label: 'PDF', click: true, highlight: rect(0.3, 0.7, 90, 26) });
        await step('key escape', { phaseDetail: 'Closing the dialog', ms: 70 });
        return finish(false, 'This app’s print dialog has no Save as PDF option, so I stopped. Try File › Export instead.');
      }

      if (/\b(pause|take over|interrupt)\b/.test(lower)) {
        await step('open_app "com.apple.TextEdit"', { outcome: 'fastpath', phaseDetail: 'Opening TextEdit', ms: 160 });
        this.phase(run.taskId, 'paused', 'You moved the mouse');
        await new Promise<void>((resolve) => {
          this.paused = resolve;
        });
        check();
        this.phase(run.taskId, 'acting', 'Picking up where I left off');
        await step('type "Hello from Wayward"', { phaseDetail: 'Typing', ms: 300 });
        return finish(true, 'Wrote “Hello from Wayward” in TextEdit.');
      }

      // Default: Notes shopping list.
      await step('open_app "com.apple.Notes"', { outcome: 'fastpath', phaseDetail: 'Opening Notes', target: at(0.62, 0.97), label: 'Notes', click: true, ms: 130 });
      await step('press #12', { detail: 'New Note', phaseDetail: 'Making a new note', target: at(0.36, 0.09), label: 'New Note', click: true, highlight: rect(0.36, 0.09, 36, 30) });
      await step('type "Shopping list"', { phaseDetail: 'Typing the title', ms: 340 });
      await step('key return', { ms: 60 });
      await step('type "Milk"', { phaseDetail: 'Adding milk', ms: 220 });
      await step('key return', { ms: 60 });
      await step('type "Eggs"', { phaseDetail: 'Adding eggs', ms: 210 });
      await step('key return', { ms: 60 });
      await step('type "Coffee"', { phaseDetail: 'Adding coffee', target: at(0.6, 0.4), label: 'Note', ms: 240, highlight: rect(0.6, 0.35, 640, 200) });
      return finish(true, 'Started a shopping list in Notes with milk, eggs and coffee.');
    } catch (error) {
      if (error instanceof Stopped) {
        this.emit({ type: 'overlay.clear' });
        this.emit({ type: 'task.done', taskId: run.taskId, ok: false, summary: 'Stopped. Nothing else was changed.', steps, elapsedMs: Date.now() - started });
        this.phase(run.taskId, 'stopped');
        return;
      }
      log.error('scenario failed', error);
      finish(false, 'Something went wrong in the mock scenario.');
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
