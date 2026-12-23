// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The app's brain: turns core events into HUD, overlay, card and tray state,
 * turns hotkeys and UI into core commands, and owns push-to-talk.
 *
 * Voice: with always-listening on, the mic stays on and core answers to the
 * wake word ("Wayward, …"); a natural pause sends. The talk hotkey addresses
 * Wayward without the name (or sends at once if already addressed); with
 * always-listening off it opens the mic for one command. Core owns the
 * listening logic and reports `voice.state`; this side owns the mic and the
 * HUD. While a task is paused, the hotkey resumes it instead.
 */

import os from 'node:os';

import { app, clipboard, dialog, nativeTheme, powerMonitor, screen, shell } from 'electron';

import type { CoreCommand, CoreEvent, Settings, StepReport, TaskPhase } from '@wayward/protocol';
import { DEFAULT_SETTINGS, providerById, validKeyRef } from '@wayward/protocol';

import { formatCombo, speakCombo, validateCombo } from '../shared/hotkeys.ts';
import { idleCloses, stopEffect } from '../shared/hud-task.ts';
import { formatDuration, humanizeAction } from '../shared/humanize.ts';
import { thisComputer } from '../shared/platform.ts';
import { PracticeFlow } from '../shared/practice.ts';
import { blockingProblem, type ProblemFix } from '../shared/problems.ts';
import type { AppPrefs, AppState, HudMode, HudStep, HudView, PrivacyPane, UiCommand, WindowRole } from '../shared/ipc.ts';
import { tierFromMemory } from '../shared/ipc.ts';
import { ConfirmCard } from './confirm.ts';
import type { CoreLink, CoreLinkStatus } from './core-link.ts';
import { Hotkeys } from './hotkeys.ts';
import { Hud } from './hud.ts';
import { cleanKey, type KeyStore } from './keys.ts';
import { LOG_PATH, scoped, tailLog } from './log.ts';
import { Mic, WINDOWS_MIC_SETTINGS } from './mic.ts';
import { Overlay } from './overlay.ts';
import { ScreenReaderWatch } from './screen-reader.ts';
import { Panels } from './panels.ts';
import { PrefsStore, sanitizePrefsPatch } from './prefs.ts';
import { WaywardTray, type TrayMode } from './tray.ts';
import { Updater, type ManualResult } from './updater.ts';
import { PROMPT_VISIBLE_MS, notesExcerpt, nextUpdateStep, restartRequest, runningFromTemporaryCopy, unsupportedReasonText } from './updater-core.ts';
import { push } from './windows.ts';
import { applyLanguage } from './language.ts';
import { t, tn } from '../shared/i18n.ts';

const log = scoped('app');
const coreLog = scoped('core-log');

/** After the mic fails, wait this long before trying always-listening again. */
const MIC_RETRY_MS = 30_000;
const DONE_HIDE_MS = 2600;
const FAIL_HIDE_MS = 4500;
const MAX_STEPS = 60;

const PRIVACY_URLS: Record<PrivacyPane, string> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  inputMonitoring: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
  automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
};

/** The OS privacy page for a pane. Windows has only the microphone switch (no TCC panes): the rest have none. */
function privacyUrl(pane: PrivacyPane): string | null {
  if (process.platform === 'win32') return pane === 'microphone' ? WINDOWS_MIC_SETTINGS : null;
  return PRIVACY_URLS[pane] ?? null;
}

function openPrivacy(pane: PrivacyPane): void {
  const url = privacyUrl(pane);
  if (url) void shell.openExternal(url);
  else log.info(`no privacy settings page for ${pane} on ${process.platform}`);
}

/** Core normally confirms a stop at once; after this the HUD closes the task itself. */
const STOP_CONFIRM_MS = 2000;

interface TaskState {
  id: string;
  request: string;
  phase: TaskPhase;
  steps: HudStep[];
  startedAt: number;
  lastLabel?: string;
  lastLabelAt: number;
}

export interface ControllerOptions {
  link: CoreLink;
  prefs: PrefsStore;
  /** Endpoint API keys (encrypted on disk). */
  keys?: KeyStore;
  snapshot: boolean;
  /** Core talks to a real driver whose screen coordinates are physical pixels (Windows), not DIPs. */
  physicalCoords?: boolean;
  /** Shut everything down before Restart to Update hands over to Squirrel.Mac. */
  prepareQuitForUpdate?: () => Promise<void>;
}

export class Controller {
  /** Onboarding's practice step: listens for the practice line; nothing runs until it's said (or typed). */
  private readonly practice = new PracticeFlow();
  private practiceSent = '';
  private lastPracticeLevelAt = 0;
  readonly hud = new Hud();
  readonly overlay = new Overlay();
  readonly card = new ConfirmCard();
  readonly mic = new Mic();
  readonly panels = new Panels();
  readonly hotkeys = new Hotkeys();
  readonly tray: WaywardTray;
  readonly updater: Updater;
  readonly link: CoreLink;
  private readonly prefs: PrefsStore;
  private readonly keys: KeyStore | null;
  private readonly snapshot: boolean;

  private state: AppState;
  private settingsKnown = false;
  private task: TaskState | null = null;
  private view: HudView;
  /** The mic: off, always on (ambient), or open for one hotkey command (session). `addressed` mirrors core's voice.state. */
  /** conversation: after a command the next words need no name (core decides; this mirrors it for the HUD). */
  private voice: { mode: 'off' | 'ambient' | 'session'; addressed: boolean; conversation?: boolean } = { mode: 'off', addressed: false };
  private micBlockedUntil = 0;
  private screenLocked = false;
  private asking: string | null = null;
  /** A task was sent to core and it has not answered yet: "nothing is running" from core is older than it. */
  private starting = false;
  /** Waits for core to confirm a stop; see stop(). */
  private stopTimer: NodeJS.Timeout | null = null;
  /** A task Stop closed without core's answer: its late events are ignored. */
  private closedTask: string | null = null;
  private hideTimer: NodeJS.Timeout | null = null;
  private hovering = false;
  private lastLocalLevelAt = 0;
  private statePushTimer: NodeJS.Timeout | null = null;
  private onboardingChecked = false;
  private taskSeq = 0;
  /** The update version the HUD already offered (Later keeps it offered only in the tray). */
  private updatePrompted: string | null = null;
  private updateTimer: NodeJS.Timeout | null = null;

  constructor(opts: ControllerOptions) {
    this.link = opts.link;
    this.prefs = opts.prefs;
    this.keys = opts.keys ?? null;
    this.snapshot = opts.snapshot;
    const settings = opts.prefs.lastSettings ?? { ...DEFAULT_SETTINGS };
    const mem = os.totalmem();
    this.updater = new Updater({
      automatic: opts.prefs.prefs.autoUpdate,
      prepareQuit: opts.prepareQuitForUpdate ?? (() => this.shutdown()),
      hooks: {
        onStatus: (status) => {
          this.state.update = status;
          this.schedulePushState();
          this.scheduleUpdateStep(0);
        },
        onManualResult: (result) => this.onManualUpdateResult(result),
        onInstallFailed: (message) => this.toast('error', t('Wayward couldn’t install the update'), message, { id: 'update-check', label: t('Try Again') }),
      },
    });
    this.state = {
      version: app.getVersion(),
      mock: opts.link.mock,
      core: opts.link.status(),
      status: null,
      settings,
      prefs: opts.prefs.prefs,
      microphone: Mic.access(),
      openAtLogin: safeLoginItem(),
      modelProgress: {},
      calibration: null,
      detectedTier: tierFromMemory(mem),
      memGB: Math.round(mem / 1024 ** 3),
      chip: os.cpus()[0]?.model ?? 'Apple Silicon',
      hotkeyErrors: [],
      logPath: LOG_PATH,
      update: this.updater.current,
      storedKeys: this.keys?.names() ?? [],
      screenReader: false,
    };
    new ScreenReaderWatch((on) => this.setScreenReader(on));
    this.view = this.blankView('hidden');
    this.tray = new WaywardTray({
      entry: () => this.openEntry(),
      talk: () => this.pttDown(),
      stop: () => this.stop(),
      resume: () => this.send({ type: 'task.resume' }),
      pause: () => this.send({ type: 'task.pause' }),
      settings: () => this.panels.openSettings(),
      about: () => this.about(),
      quit: () => app.quit(),
      setListening: (on) => this.send({ type: 'settings.set', patch: { alwaysListening: on } }),
      fix: (fix) => this.applyFix(fix),
      checkForUpdates: () => this.updater.checkNow(),
      restartToUpdate: () => this.restartToUpdate(),
      openReleaseNotes: () => this.openReleaseNotes(),
    });
    for (const target of [this.hud, this.overlay, this.card, this.panels]) target.snapshotMode = opts.snapshot;
    this.overlay.physicalCoords = !!opts.physicalCoords;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  start(): void {
    this.tray.start();
    this.overlay.reducedMotion = nativeTheme.prefersReducedTransparency || false;
    this.overlay.start();
    this.hud.ensure();
    this.hud.onResize = (frame) => this.card.setAnchor(frame);
    this.hud.onEntryBlur = () => this.closeEntry();
    if (!this.snapshot) this.mic.preload();
    this.mic.onFrame = (pcm, level) => {
      this.send({ type: 'voice.audio', pcm });
      if (this.practice.active && Date.now() - this.lastPracticeLevelAt > 45) {
        this.lastPracticeLevelAt = Date.now();
        push(this.panels.onboarding, { kind: 'level', level });
      }
      if (!this.voice.addressed && !this.view.hearing) return;
      this.lastLocalLevelAt = Date.now();
      this.hud.level(level);
    };
    // Stop listening while the Mac is locked or asleep; pick up again after.
    const locked = (on: boolean) => () => {
      this.screenLocked = on;
      this.syncListening();
    };
    powerMonitor.on('lock-screen', locked(true));
    powerMonitor.on('unlock-screen', locked(false));
    powerMonitor.on('suspend', locked(true));
    powerMonitor.on('resume', locked(false));
    this.mic.onError = (message, name) => this.micFailed(message, name);
    this.panels.onClosedOnboarding = () => this.endPractice();
    this.link.onEvent((event) => this.onCoreEvent(event));
    this.link.onStatus((status) => this.onLinkStatus(status));
    this.applyHotkeys();
    this.refreshTray();
    this.link.start();
    if (!this.snapshot) {
      // If core never reports settings (missing or crashing), decide onboarding from what we know.
      setTimeout(() => this.maybeOnboard(), 3500);
    }
    nativeTheme.on('updated', () => this.schedulePushState());
    if (!this.snapshot) this.updater.start();
  }

  async shutdown(): Promise<void> {
    this.updater.dispose();
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.hotkeys.clearAll();
    await this.mic.stop().catch(() => undefined);
    await this.link.stop();
    this.tray.destroy();
  }

  get appState(): AppState {
    return this.state;
  }

  send(cmd: CoreCommand): void {
    this.link.send(cmd);
  }

  // ── State to renderers and tray ───────────────────────────────────────────

  private schedulePushState(): void {
    if (this.statePushTimer) return;
    this.statePushTimer = setTimeout(() => {
      this.statePushTimer = null;
      this.state.hotkeyErrors = [...this.hotkeys.errors];
      this.panels.broadcast({ kind: 'state', state: this.state });
      this.refreshTray();
    }, 40);
  }

  private refreshTray(): void {
    const t = this.task;
    const ambient = this.voice.mode === 'ambient';
    const now = t ? (this.view.mode === 'acting' ? this.view.headline : (t.steps[t.steps.length - 1]?.text ?? '')) : '';
    this.tray.update(this.state, { task: t && t.id !== '' ? { phase: t.phase, request: t.request, step: t.steps.length, now } : null, ambient });
    let mode: TrayMode = ambient ? 'ambient' : 'idle';
    if (this.voice.addressed) mode = 'listening';
    else if (this.card.request || this.state.core.state === 'failed') mode = 'attention';
    else if (t?.phase === 'paused') mode = 'paused';
    else if (t && ['thinking', 'acting', 'transcribing', 'confirming'].includes(t.phase)) mode = 'working';
    this.tray.setMode(mode);
  }

  /** Do what a problem's fix says (shared/problems.ts): from the menu, Settings or the HUD. */
  private applyFix(fix: ProblemFix): void {
    if (fix.kind === 'restart-core') this.link.restart();
    else if (fix.kind === 'onboarding') this.panels.openOnboarding();
    else this.panels.openSettings(fix.section);
  }

  private hotkeyLabels() {
    const s = this.state.settings;
    return {
      ptt: formatCombo(s.pushToTalk),
      // With a screen reader on, spoken answers go through the talk hotkey (core ignores the name then).
      wake: s.alwaysListening && !this.state.screenReader ? s.wakeWord : undefined,
      stop: formatCombo(s.stopHotkey),
      approve: formatCombo(s.approveHotkey),
      entry: formatCombo(this.state.prefs.entryHotkey),
    };
  }

  private blankView(mode: HudMode): HudView {
    return {
      mode,
      request: '',
      partial: '',
      headline: '',
      detail: '',
      steps: [],
      ok: true,
      meta: '',
      toggled: false,
      ambient: this.state?.settings?.alwaysListening ?? false,
      wakeWord: this.state?.settings?.wakeWord ?? 'Wayward',
      hotkeys: this.state ? this.hotkeyLabels() : { ptt: formatCombo('ctrl+alt+space'), stop: formatCombo('ctrl+alt+escape'), approve: formatCombo('ctrl+alt+return'), entry: formatCombo('ctrl+alt+k') },
      taskKey: '',
    };
  }

  /**
   * While the user types a task in the entry box, task updates don't take the
   * box away; only `force` renders (submit, close, errors, questions) do.
   */
  private render(patch: Partial<HudView>, force = false): void {
    if (this.view.mode === 'entry' && !force && patch.mode !== undefined && patch.mode !== 'entry') return;
    const next: HudView = { ...this.view, ...patch, hotkeys: this.hotkeyLabels(), hearing: this.hearingNow() };
    if (next.mode !== 'done') delete next.hideAt;
    if (next.mode !== 'error') delete next.action;
    if (next.mode !== 'update') delete next.update;
    this.view = next;
    if (this.hideTimer && next.mode !== 'done' && next.mode !== 'error' && next.mode !== 'update') {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.hud.setView(next);
    this.refreshTray();
    // Wayward just went quiet: a ready update may be offered (or a queued restart done) now.
    if (next.mode === 'hidden' && this.state.update.state === 'ready') this.scheduleUpdateStep(1500);
  }

  /** Speech reaches Wayward right now without saying the name. */
  private hearingNow(): boolean {
    if (this.voice.mode === 'off') return false;
    return this.voice.addressed || !!this.voice.conversation || !!this.asking || !!this.card.request;
  }

  /** A real task is on screen (not just a command being spoken). */
  private taskRunning(): boolean {
    return !!this.task && this.task.id !== '' && ['thinking', 'acting', 'paused', 'confirming', 'asking'].includes(this.view.mode);
  }

  /** Hide, or in a conversation settle into the small "still listening" pill. */
  private hideHud(): void {
    if (this.voice.conversation && !this.voice.addressed && !this.asking && (!this.task || this.task.id === '')) {
      this.render({ ...this.blankView('listening'), ...this.listeningView(), conversation: true, taskKey: this.view.taskKey }, true);
      return;
    }
    this.render({ ...this.blankView('hidden'), taskKey: this.view.taskKey }, true);
  }

  private scheduleHide(ms: number): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    if (this.snapshot) return;
    // A problem that comes with a fix stays until it's fixed or dismissed.
    if (this.view.mode === 'error' && this.view.action) return;
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (this.hovering) {
        this.scheduleHide(1500);
        return;
      }
      if (this.view.mode === 'done' || this.view.mode === 'error' || this.view.mode === 'update') this.hideHud();
    }, ms);
  }

  // ── Core link status ──────────────────────────────────────────────────────

  private onLinkStatus(status: CoreLinkStatus): void {
    const prev = this.state.core.state;
    this.state.core = status;
    if (status.state === 'up' && prev !== 'up' && this.practice.active) this.send({ type: 'voice.hold', on: true });
    if (status.state === 'up' && prev !== 'up') this.send({ type: 'a11y.screenReader', on: this.state.screenReader });
    this.schedulePushState();
    this.syncListening();
    if (status.state === 'restarting' && prev !== 'restarting') {
      this.abandonTask(t('Wayward’s engine stopped while working. Restarting it…'));
    } else if (status.state === 'failed') {
      this.render({
        ...this.blankView('error'),
        headline: t('Wayward’s engine keeps crashing'),
        detail: status.detail ?? t('Open the logs for details.'),
        action: { id: 'restart-core', label: t('Restart Engine') },
      });
      this.scheduleHide(9000);
    } else if (status.state === 'missing' && !this.snapshot) {
      this.render({
        ...this.blankView('error'),
        headline: t('Wayward’s engine isn’t built yet'),
        detail: status.detail ?? '',
      });
      this.scheduleHide(6000);
    } else if (status.state === 'up' && prev === 'restarting' && this.view.mode === 'error') {
      this.hideHud();
    }
  }

  /** Core went away mid-task: close the card, clear the cursor, say so. */
  private abandonTask(message: string): void {
    const pending = this.card.request;
    if (pending) this.closeConfirm(pending.confirmId, false, 'stopped');
    if (this.practice.finished(false)) this.pushPractice();
    this.overlay.clear();
    // Core is restarting: its listener is gone. Close the mic; syncListening reopens it once core is back.
    this.voice.addressed = false;
    if (this.voice.mode !== 'off') {
      this.voice.mode = 'off';
      void this.mic.stop();
    }
    this.asking = null;
    if (this.task || this.view.mode !== 'hidden') {
      this.task = null;
      this.render({ ...this.blankView('error'), headline: t('Wayward hit a snag'), detail: message, taskKey: this.view.taskKey });
      this.scheduleHide(FAIL_HIDE_MS);
    }
  }

  // ── Core events ───────────────────────────────────────────────────────────

  onCoreEvent(event: CoreEvent): void {
    if (this.closedTask && 'taskId' in event && event.taskId === this.closedTask) return;
    switch (event.type) {
      case 'ready':
        this.state.status = event.status;
        if (event.status?.detectedTier) this.state.detectedTier = event.status.detectedTier;
        this.onStatus();
        return;
      case 'status':
        this.state.status = event.status;
        if (event.status?.detectedTier) this.state.detectedTier = event.status.detectedTier;
        this.onStatus();
        return;
      case 'settings':
        this.onSettings(event.settings);
        return;
      case 'task.request':
        this.ensureTask(event.taskId).request = event.text;
        this.render({ request: event.text, partial: '' });
        return;
      case 'task.phase':
        this.onPhase(event.taskId, event.phase, event.detail);
        return;
      case 'voice.state':
        this.onVoiceState(event.state, event.via);
        return;
      case 'voice.partial':
        if (!this.voice.addressed) return;
        if (typeof this.view.steering === 'string') {
          this.render({ steering: event.text });
          return;
        }
        if (this.view.mode !== 'listening') this.render({ ...this.listeningView() });
        this.render({ partial: event.text });
        if (this.practice.active) {
          this.practice.partial(event.text);
          this.pushPractice();
        }
        return;
      case 'voice.final':
        if (typeof this.view.steering === 'string' || (this.taskRunning() && !this.asking && this.view.mode !== 'confirming')) {
          this.render({ steering: null });
          return;
        }
        if (this.practice.waiting && !this.asking && !this.card.request) {
          // Core held the command (voice.hold): run the practice task only if this was its line.
          const run = this.practiceHeard(event.text);
          if (run) {
            this.starting = true;
            this.send({ type: 'task.start', text: run, source: 'voice' });
            this.render({ mode: 'thinking', request: event.text, partial: '', headline: '', detail: '' });
          } else {
            this.task = null;
            this.hideHud();
          }
          return;
        }
        if (this.task && !this.asking) this.task.request = event.text;
        if (this.asking) {
          // Answered by voice: the question is done; show the answer while Wayward carries on.
          this.asking = null;
          this.render({ mode: 'thinking', request: event.text, partial: '', headline: '', detail: '' });
        } else if (this.card.request) this.render({ partial: '' });
        else this.render({ mode: 'thinking', request: event.text, partial: '', headline: '', detail: '' });
        return;
      case 'voice.level':
        if (Date.now() - this.lastLocalLevelAt > 250) this.hud.level(Math.min(1, event.rms * 4));
        return;
      case 'task.step':
        this.onStep(event.taskId, event.step);
        return;
      case 'task.ask':
        this.asking = event.question;
        this.ensureTask(event.taskId);
        this.render({ mode: 'asking', headline: event.question, detail: '' }, true);
        return;
      case 'task.done':
        this.onDone(event.taskId, event.ok, event.summary, event.steps, event.elapsedMs);
        return;
      case 'confirm.request':
        this.card.setAnchor(this.hud.bounds());
        this.card.show(event.confirm, this.hotkeyLabels());
        this.hotkeys.set('approve', this.state.settings.approveHotkey, () => this.approveFromHotkey());
        this.ensureTask(event.confirm.taskId);
        this.render({ mode: 'confirming', headline: event.confirm.title, detail: t('Waiting for your OK') });
        this.schedulePushState();
        return;
      case 'confirm.closed':
        this.closeConfirm(event.confirmId, event.approved, event.reason);
        return;
      case 'overlay.cursor':
        if (this.task && event.label) {
          this.task.lastLabel = event.label;
          this.task.lastLabelAt = Date.now();
        }
        this.overlay.cursor(event.x, event.y, event.label, event.click);
        return;
      case 'overlay.highlight':
        this.overlay.highlight(event.rect, event.label, event.ttlMs);
        return;
      case 'overlay.clear':
        this.overlay.clear();
        return;
      case 'hotkey':
        this.onHotkey(event.id, event.phase);
        return;
      case 'speak':
        // Core speaks with the system voice; nothing to do here.
        return;
      case 'log':
        coreLog[event.level](event.message);
        return;
      case 'model.progress':
        this.state.modelProgress[event.role] = { role: event.role, phase: event.phase, ...(event.detail ? { detail: event.detail } : {}), at: Date.now() };
        this.schedulePushState();
        return;
      case 'calibration':
        this.state.calibration = event.result;
        this.schedulePushState();
        return;
      default:
        return;
    }
  }

  private onStatus(): void {
    const s = this.state.status;
    if (s?.microphone && s.microphone !== 'unknown') {
      // Core may know better (e.g. after a grant); otherwise ask the OS.
    }
    this.state.microphone = Mic.access();
    this.applyHotkeys();
    this.syncListening();
    this.schedulePushState();
  }

  private onSettings(settings: Settings): void {
    const prev = this.state.settings;
    this.state.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.settingsKnown = true;
    this.prefs.rememberSettings(this.state.settings);
    applyLanguage(this.state.settings.language);
    this.syncOverlay();
    if (prev.approveHotkey !== this.state.settings.approveHotkey && this.card.request) {
      this.hotkeys.set('approve', this.state.settings.approveHotkey, () => this.approveFromHotkey());
    }
    this.applyHotkeys();
    this.view = { ...this.view, ambient: this.state.settings.alwaysListening, wakeWord: this.state.settings.wakeWord };
    this.syncListening();
    this.schedulePushState();
    if (this.view.mode !== 'hidden') this.render({});
    this.maybeOnboard();
  }

  private maybeOnboard(): void {
    if (this.onboardingChecked || this.snapshot) return;
    const coreDown = ['missing', 'failed'].includes(this.state.core.state);
    if (!this.settingsKnown && !coreDown && !this.prefs.lastSettings) return;
    this.onboardingChecked = true;
    if (!this.state.settings.onboarded) {
      log.info('first run: opening onboarding');
      this.panels.openOnboarding();
    }
  }

  private ensureTask(taskId: string): TaskState {
    if (taskId) this.starting = false;
    if (!this.task || this.task.id !== taskId) {
      this.task = { id: taskId, request: '', phase: 'thinking', steps: [], startedAt: Date.now(), lastLabelAt: 0 };
      this.taskSeq += 1;
      this.view = { ...this.view, steps: [], taskKey: `${taskId}:${this.taskSeq}` };
    }
    return this.task;
  }

  private listeningView(): Partial<HudView> {
    return { mode: 'listening', conversation: false, partial: '', headline: '', detail: this.asking ? this.asking : '', toggled: true, ambient: this.voice.mode === 'ambient', wakeWord: this.state.settings.wakeWord };
  }

  private onPhase(taskId: string, phase: TaskPhase, detail?: string): void {
    if (phase === 'idle') {
      // Includes "thinking" shown for words core then dropped: nothing else would take it away.
      if (!taskId && idleCloses(this.view.mode, this.task?.id, this.starting)) {
        this.task = null;
        this.asking = null;
        this.hideHud();
      }
      return;
    }
    const task = this.ensureTask(taskId);
    task.phase = phase;
    switch (phase) {
      case 'listening':
        if (this.view.mode !== 'listening') this.render({ ...this.listeningView(), request: '' });
        break;
      case 'transcribing':
        this.render({ mode: 'transcribing', headline: '', detail: '' });
        break;
      case 'thinking':
        if (this.asking) break;
        this.render({ mode: 'thinking', headline: detail ?? '', detail: '' });
        break;
      case 'acting':
        if (this.asking && this.view.mode === 'asking') break;
        this.render({ mode: 'acting', headline: detail ?? this.view.headline ?? '', detail: '' });
        break;
      case 'confirming':
        this.render({ mode: 'confirming', headline: detail ?? this.view.headline, detail: t('Waiting for your OK') });
        break;
      case 'paused':
        this.render({ mode: 'paused', headline: t('You took over'), detail: detail ?? '' });
        this.applyHotkeys();
        break;
      case 'done':
      case 'failed':
      case 'stopped':
        // task.done carries the summary; if it never comes, close out ourselves.
        setTimeout(() => {
          if (this.task?.id === taskId) this.onDone(taskId, phase === 'done', phase === 'stopped' ? t('Stopped.') : phase === 'failed' ? t('That didn’t work.') : t('Done.'), task.steps.length, Date.now() - task.startedAt);
        }, 600);
        break;
      default:
        break;
    }
    this.applyHotkeys();
    this.schedulePushState();
  }

  private onStep(taskId: string, step: StepReport): void {
    const task = this.ensureTask(taskId);
    const ref = /#\d+/.test(step.action);
    const recentLabel = task.lastLabel && Date.now() - task.lastLabelAt < 3000 ? task.lastLabel : undefined;
    const label = step.outcome === 'ok' || step.outcome === 'fastpath' ? (ref ? step.target ?? recentLabel : undefined) : undefined;
    const text = humanizeAction(step.action, label);
    const entry: HudStep = { index: step.index, text, outcome: step.outcome, risk: step.risk, ms: step.ms, ...(step.detail && step.outcome !== 'ok' && step.outcome !== 'fastpath' ? { detail: step.detail } : {}) };
    const steps = [...task.steps.filter((s) => s.index !== step.index), entry].sort((a, b) => a.index - b.index).slice(-MAX_STEPS);
    task.steps = steps;
    const patch: Partial<HudView> = { steps };
    if (this.view.mode === 'acting' || this.view.mode === 'thinking') {
      patch.mode = 'acting';
      patch.headline = text;
    }
    this.render(patch);
  }

  private onDone(taskId: string, ok: boolean, summary: string, steps: number, elapsedMs: number): void {
    if (this.task && this.task.id !== taskId) return;
    this.starting = false;
    this.clearStopTimer();
    if (this.practice.finished(ok)) this.pushPractice();
    const pending = this.card.request;
    if (pending && pending.taskId === taskId) this.closeConfirm(pending.confirmId, false, 'stopped');
    const task = this.task;
    this.task = null;
    this.asking = null;
    this.overlay.clear();
    const meta = [steps > 0 ? tn(steps, '{0} step', '{0} steps') : '', elapsedMs > 0 ? formatDuration(elapsedMs) : ''].filter(Boolean).join(' · ');
    // It failed and Wayward is missing a permission or its screen helper: say that, with the fix, until it's dealt with.
    const blocked = ok ? null : blockingProblem(this.state);
    if (blocked) {
      this.render({ ...this.blankView('error'), headline: blocked.title, detail: blocked.detail, meta: steps > 0 ? t('stopped after step {0}', steps) : t('stopped before the first step'), action: { id: 'open-permissions', label: t('Fix in Settings') }, taskKey: this.view.taskKey });
      this.applyHotkeys();
      this.schedulePushState();
      return;
    }
    // Overheard talk to someone else: no card, just go back to listening.
    if (ok && steps === 0 && /^not for me[.!]*$/i.test(summary.trim())) {
      if (this.hideTimer) clearTimeout(this.hideTimer);
      this.hideTimer = null;
      this.hideHud();
      this.applyHotkeys();
      this.schedulePushState();
      return;
    }
    const hideMs = ok ? DONE_HIDE_MS : FAIL_HIDE_MS;
    this.render({ mode: 'done', ok, headline: summary, detail: '', meta, steps: task?.steps ?? this.view.steps, hideAt: this.snapshot ? undefined : Date.now() + hideMs });
    this.scheduleHide(hideMs);
    this.applyHotkeys();
    this.schedulePushState();
  }

  private closeConfirm(confirmId: string, approved: boolean, reason: string): void {
    this.card.close(confirmId, approved, reason);
    if (!this.card.request) this.hotkeys.clear('approve');
    if (this.view.mode === 'confirming') {
      this.render({ mode: 'acting', headline: approved ? t('Going ahead') : t('Cancelled'), detail: '' });
    }
    this.schedulePushState();
  }

  private approveFromHotkey(): void {
    const req = this.card.request;
    if (!req) return;
    log.info(`approved ${req.confirmId} by hotkey`);
    this.send({ type: 'confirm.reply', confirmId: req.confirmId, approve: true });
  }

  // ── Hotkeys and push-to-talk ──────────────────────────────────────────────

  /** Electron-side hotkeys. Fallback PTT/stop only when the driver can't do them. */
  applyHotkeys(): void {
    const entry = this.state.prefs.entryHotkey;
    if (!validateCombo(entry)) this.hotkeys.set('entry', entry, () => this.openEntry());
    const driverUp = this.state.status?.driver === 'connected' && !this.link.mock;
    const fallback = !driverUp && !this.snapshot;
    if (fallback) {
      this.hotkeys.set('ptt-fallback', this.state.settings.pushToTalk, () => this.fallbackPtt());
      const busy = !!this.task || this.voice.addressed;
      if (busy) this.hotkeys.set('stop-fallback', this.state.settings.stopHotkey, () => this.stop());
      else this.hotkeys.clear('stop-fallback');
    } else {
      this.hotkeys.clear('ptt-fallback');
      this.hotkeys.clear('stop-fallback');
    }
  }

  private onHotkey(id: string, phase: 'down' | 'up'): void {
    if (id === 'ptt') {
      if (phase === 'down') this.pttDown();
    } else if (id === 'stop' && phase === 'down') {
      this.stop();
    } else if (id === 'approve' && phase === 'down') {
      this.approveFromHotkey();
    }
  }

  private fallbackPtt(): void {
    this.pttDown();
  }

  /** Whether the mic should be on all the time right now. */
  private wantsAmbient(): boolean {
    const st = this.state;
    return (
      !this.snapshot &&
      !this.link.mock &&
      st.settings.alwaysListening &&
      (st.settings.onboarded || this.practice.active) &&
      st.core.state === 'up' &&
      st.status?.voice === 'ready' &&
      Mic.access() === 'granted' &&
      !this.screenLocked &&
      Date.now() >= this.micBlockedUntil
    );
  }

  /** Start or stop always-listening to match settings, permissions and core. */
  private syncListening(): void {
    const want = this.wantsAmbient();
    if (want && this.voice.mode === 'off') {
      this.voice.mode = 'ambient';
      void this.mic.start();
      this.send({ type: 'voice.begin', ambient: true });
      log.info(`listening for “${this.state.settings.wakeWord}”`);
    } else if (want && this.voice.mode === 'session') {
      this.voice.mode = 'ambient';
      this.send({ type: 'voice.begin', ambient: true });
    } else if (!want && this.voice.mode === 'ambient') {
      this.voice.mode = 'off';
      this.send({ type: 'voice.end' });
      void this.mic.stop();
      log.info('stopped always-listening');
    }
    this.refreshTray();
    this.pushPractice();
  }

  pttDown(): void {
    if (this.task?.phase === 'paused') {
      this.send({ type: 'task.resume' });
      this.render({ mode: 'acting', headline: t('Picking up where I left off'), detail: '' });
      return;
    }
    if (this.voice.mode !== 'off') {
      this.send({ type: 'voice.press' });
      return;
    }
    const access = Mic.access();
    if (access === 'denied' || access === 'restricted') {
      this.micFailed(t('Wayward isn’t allowed to use the microphone.'), 'NotAllowedError');
      return;
    }
    if (this.view.mode === 'entry') this.closeEntry();
    this.voice.mode = 'session';
    void this.mic.start();
    this.send({ type: 'voice.begin', ambient: false });
  }

  /** Core's listener changed state. */
  private onVoiceState(state: 'off' | 'ambient' | 'conversation' | 'addressed', via?: 'wake' | 'hotkey' | 'answer' | 'conversation'): void {
    const was = this.voice.addressed;
    const wasConversation = !!this.voice.conversation;
    this.voice.addressed = state === 'addressed';
    if (state !== 'addressed') this.voice.conversation = state === 'conversation';
    if (state === 'addressed' && !was && this.taskRunning()) {
      // Talking over a running task steers it: keep the task on screen, show the words in it.
      if (via !== 'answer') this.render({ steering: '' });
    } else if (state === 'addressed' && !was) {
      if (this.view.mode === 'entry') this.closeEntry();
      // Answering a question keeps the question on screen.
      if (via === 'answer' && (this.asking || this.view.mode === 'confirming')) this.render({ partial: '' });
      else this.render({ ...this.listeningView(), request: this.asking ? this.view.request : '', steps: this.asking ? this.view.steps : [] }, true);
    } else if (state !== 'addressed' && was && typeof this.view.steering === 'string') {
      this.render({ steering: null });
    } else if (state !== 'addressed' && was) {
      if (this.view.mode === 'listening') {
        if (this.asking) this.render({ mode: 'asking', headline: this.asking, detail: '', partial: '' });
        else if (!this.task || this.task.id === '') this.hideHud();
      }
    } else if (state === 'conversation' && !wasConversation && (this.view.mode === 'hidden' || this.view.mode === 'listening')) {
      this.hideHud();
    } else if (state === 'ambient' && wasConversation && this.view.mode === 'listening' && this.view.conversation) {
      this.hideHud();
    }
    if (state === 'off' && this.voice.mode === 'session') {
      this.voice.mode = 'off';
      void this.mic.stop();
    } else if (state === 'off' && this.voice.mode === 'ambient') {
      // Core closed the stream on its own (it restarted): reopen it.
      this.voice.mode = 'off';
      void this.mic.stop().then(() => this.syncListening());
    }
    // Keep the waveform in step with whether Wayward can hear without the name.
    if (this.view.mode !== 'hidden' && !!this.view.hearing !== this.hearingNow()) this.render({});
    this.applyHotkeys();
    this.refreshTray();
    this.pushPractice();
  }

  /** Drop the command being spoken; the mic stays on in ambient mode. */
  private cancelVoice(): void {
    if (!this.voice.addressed && this.voice.mode !== 'session' && !this.voice.conversation) return;
    this.send({ type: 'voice.cancel' });
    this.voice.conversation = false;
    this.voice.addressed = false;
    if (this.asking) this.render({ mode: 'asking', headline: this.asking, detail: '' });
    else if (this.view.mode === 'listening') this.hideHud();
  }

  private micFailed(message: string, name?: string): void {
    const denied = name === 'NotAllowedError' || name === 'SecurityError';
    if (this.voice.mode !== 'off') {
      this.send({ type: 'voice.cancel' });
      this.send({ type: 'voice.end' });
      this.voice = { mode: 'off', addressed: false };
      this.micBlockedUntil = Date.now() + MIC_RETRY_MS;
      setTimeout(() => this.syncListening(), MIC_RETRY_MS + 100);
    }
    this.state.microphone = Mic.access();
    this.render({
      ...this.blankView('error'),
      headline: denied ? t('Wayward can’t hear you') : t('The microphone didn’t start'),
      detail: denied ? micDeniedHint() + formatCombo(this.state.prefs.entryHotkey) + '.' : message,
      ...(denied ? { action: { id: 'open-mic-settings' as const, label: t('Open Microphone Settings') } } : {}),
      taskKey: this.view.taskKey,
    }, true);
    this.scheduleHide(7000);
    this.schedulePushState();
    this.pushPractice();
  }

  stop(): void {
    if (this.view.mode === 'entry') {
      this.closeEntry();
      return;
    }
    if (this.voice.addressed && !this.task?.request) {
      this.cancelVoice();
      return;
    }
    if (this.voice.addressed) this.cancelVoice();
    const pending = this.card.request;
    if (pending) this.send({ type: 'confirm.reply', confirmId: pending.confirmId, approve: false });
    const effect = stopEffect(this.view.mode, this.task?.id);
    if (effect === 'none') return;
    // Sent even with no task on screen: one may be starting in core.
    this.send({ type: 'task.stop' });
    if (effect === 'close') {
      this.starting = false;
      this.task = null;
      this.asking = null;
      this.hideHud();
      return;
    }
    this.render({ detail: t('Stopping…') });
    const taskId = this.task!.id;
    this.clearStopTimer();
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      const task = this.task;
      if (task?.id !== taskId) return;
      log.warn(`core did not confirm the stop in ${STOP_CONFIRM_MS} ms; closing the task`);
      this.onDone(taskId, false, t('Stopped.'), task.steps.length, Date.now() - task.startedAt);
      this.closedTask = taskId;
    }, STOP_CONFIRM_MS);
  }

  private clearStopTimer(): void {
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = null;
  }

  // ── Text entry ────────────────────────────────────────────────────────────

  openEntry(): void {
    if (this.view.mode === 'asking') {
      this.render({});
      return;
    }
    if (this.view.mode === 'entry') return;
    if (this.voice.addressed) this.cancelVoice();
    this.render({ ...this.blankView('entry'), taskKey: `entry:${Date.now()}` }, true);
  }

  /** Close the entry box; if a task is running, show it again. */
  private closeEntry(): void {
    if (this.view.mode !== 'entry') return;
    const task = this.task;
    if (!task) {
      this.hideHud();
      return;
    }
    const mode: HudMode =
      task.phase === 'paused' ? 'paused' : task.phase === 'confirming' ? 'confirming' : task.phase === 'listening' || task.phase === 'transcribing' ? task.phase : task.steps.length ? 'acting' : 'thinking';
    const last = task.steps[task.steps.length - 1];
    this.render({ ...this.blankView(mode), request: task.request, steps: task.steps, headline: mode === 'paused' ? t('You took over') : (last?.text ?? ''), taskKey: `${task.id}:${this.taskSeq}` }, true);
  }

  private submitTask(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    log.info(`text task (${trimmed.length} chars)`);
    this.starting = true;
    this.send({ type: 'task.start', text: trimmed, source: 'text' });
    this.render({ ...this.blankView('thinking'), request: trimmed, taskKey: `text:${Date.now()}` }, true);
  }

  // ── UI commands ───────────────────────────────────────────────────────────

  handleUi(role: WindowRole | undefined, cmd: UiCommand, senderClose: () => void): void {
    if (!role) return;
    const from = (...roles: WindowRole[]) => roles.includes(role);
    const panel = from('onboarding', 'settings');
    switch (cmd.type) {
      case 'hud.submit':
        if (!from('hud')) return;
        if (this.practice.waiting) {
          // Typed instead of said: the same rule as speech.
          const run = this.practiceHeard(cmd.text);
          if (run) this.submitTask(run);
          else this.closeEntry();
          return;
        }
        this.submitTask(cmd.text);
        return;
      case 'hud.answer':
        if (!from('hud') || !this.asking) return;
        this.send({ type: 'task.answer', text: cmd.text.trim() });
        this.asking = null;
        this.render({ mode: 'thinking', request: cmd.text.trim(), partial: '', headline: '', detail: '' });
        return;
      case 'hud.close':
        if (!from('hud')) return;
        if (this.view.mode === 'entry') this.closeEntry();
        else if (this.view.mode === 'asking') this.render({});
        else if (this.view.mode === 'done' || this.view.mode === 'error' || this.view.mode === 'update') this.hideHud();
        return;
      case 'hud.resize':
        if (from('hud')) this.hud.resize(cmd.height);
        return;
      case 'hud.announce': {
        if (!from('hud') || !this.state.screenReader) return;
        this.send({ type: 'a11y.announce', text: cmd.text, assertive: cmd.assertive });
        // macOS doesn't speak announcements from a background app, and Wayward's windows never
        // take focus: say the moments that need the user out loud, in Wayward's own voice.
        const line = this.spokenLine();
        if (line) this.send({ type: 'a11y.announce', text: line, speak: true });
        return;
      }
      case 'hud.hover':
        if (!from('hud')) return;
        this.hovering = cmd.on;
        return;
      case 'hud.stop':
        if (from('hud')) this.stop();
        return;
      case 'hud.action':
        if (!from('hud')) return;
        if (cmd.id === 'restart-core') this.link.restart();
        else if (cmd.id === 'open-settings') this.panels.openSettings();
        else if (cmd.id === 'open-permissions') this.panels.openSettings('permissions');
        else if (cmd.id === 'open-mic-settings') openPrivacy('microphone');
        else if (cmd.id === 'open-onboarding') this.panels.openOnboarding();
        else if (cmd.id === 'update-check') this.updater.checkNow();
        else if (cmd.id === 'update-notes') {
          // The prompt stays: the user may still choose Restart or Later.
          this.openReleaseNotes();
          return;
        } else if (cmd.id === 'update-restart') {
          // Offered only while Wayward is idle; restartRequest still checks.
          if (this.restartToUpdate()) return;
        }
        this.hideHud();
        return;
      case 'confirm.reply':
        if (!from('confirm')) return;
        if (this.card.request?.confirmId !== cmd.confirmId) return;
        log.info(`confirm ${cmd.confirmId}: ${cmd.approve ? 'approved' : 'cancelled'} by click`);
        this.send({ type: 'confirm.reply', confirmId: cmd.confirmId, approve: cmd.approve });
        return;
      case 'confirm.resize':
        if (from('confirm')) this.card.resize(cmd.height);
        return;
      case 'confirm.hold':
        if (!from('confirm') || typeof cmd.on !== 'boolean' || this.card.request?.confirmId !== cmd.confirmId) return;
        this.send({ type: 'confirm.hold', confirmId: cmd.confirmId, on: cmd.on });
        return;
      case 'mic.frame':
        if (from('mic')) this.mic.handleFrame(cmd.pcm, cmd.level);
        return;
      case 'mic.state':
        if (from('mic')) this.mic.handleState(cmd.state, cmd.error, cmd.errorName);
        return;
      case 'mic.info':
        if (from('mic') && typeof cmd.text === 'string') log.info(`mic: ${cmd.text.slice(0, 200)}`);
        return;
      case 'sandbox.result':
        if (from('sandbox')) this.panels.broadcast({ kind: 'sandbox-result', ok: cmd.ok });
        return;
      case 'window.close':
        if (from('onboarding', 'settings', 'sandbox')) senderClose();
        return;
      default:
        break;
    }
    if (!panel) {
      log.warn(`refused ${cmd.type} from ${role}`);
      return;
    }
    switch (cmd.type) {
      case 'settings.set':
        this.setSettings(cmd.patch);
        return;
      case 'prefs.set':
        this.setPrefs(cmd.patch);
        return;
      case 'login.set':
        this.setLogin(cmd.on);
        return;
      case 'models.prepare':
        this.send({ type: 'models.prepare' });
        return;
      case 'permissions.request':
        this.send({ type: 'permissions.request', kind: cmd.kind });
        return;
      case 'permissions.reset':
        this.send({ type: 'permissions.reset', kind: cmd.kind });
        return;
      case 'driver.install':
        if (process.platform === 'darwin' && app.isPackaged && runningFromTemporaryCopy(process.execPath)) {
          void this.offerMoveToApplications();
          return;
        }
        this.send({ type: 'driver.install' });
        return;
      case 'calibrate':
        this.send({ type: 'calibrate' });
        return;
      case 'status.refresh':
        this.send({ type: 'status.get' });
        this.state.microphone = Mic.access();
        this.schedulePushState();
        return;
      case 'mic.request':
        void Mic.request().then((granted) => {
          log.info(`microphone ${granted ? 'granted' : 'not granted'}`);
          this.state.microphone = Mic.access();
          this.send({ type: 'status.get' });
          this.schedulePushState();
        });
        return;
      case 'open.privacy':
        openPrivacy(cmd.pane);
        return;
      case 'open.logs':
        void shell.openPath(LOG_PATH);
        return;
      case 'diagnostics.copy':
        clipboard.writeText(this.diagnostics());
        return;
      case 'core.restart':
        this.link.restart();
        return;
      case 'practice':
        // The practice run acts in TextEdit, a real app: Wayward never acts on its own
        // windows (safety floor), so a practice window drawn by Wayward can't be used.
        if (from('onboarding')) this.onPractice(cmd.action);
        return;
      case 'onboarding.finish':
        this.finishOnboarding();
        return;
      case 'onboarding.open':
        this.panels.openOnboarding(0);
        return;
      case 'settings.open':
        this.panels.openSettings();
        return;
      case 'update.check':
        this.updater.checkNow();
        return;
      case 'update.install':
        this.restartToUpdate();
        return;
      case 'update.notes':
        this.openReleaseNotes();
        return;
      case 'endpoint.key':
        if (from('settings')) this.setEndpointKey(cmd.ref, cmd.key);
        return;
      case 'open.keyPage': {
        // Only the pages listed with the presets, never a URL from the renderer.
        const page = providerById(cmd.provider)?.keyPage;
        if (page && /^https:\/\//.test(page)) void shell.openExternal(page);
        return;
      }
      default:
        return;
    }
  }

  // ── Onboarding practice ───────────────────────────────────────────────────

  private onPractice(action: string): void {
    if (action === 'begin') {
      if (!this.practice.active) {
        this.practice.begin();
        // Core reports what it hears but runs nothing; listen even before onboarding is done.
        this.send({ type: 'voice.hold', on: true });
        this.syncListening();
      }
      this.practiceSent = '';
      this.pushPractice();
    } else if (action === 'end') {
      this.endPractice();
    } else if (action === 'talk') {
      this.pttDown();
    } else if (action === 'type') {
      this.openEntry();
    }
  }

  private endPractice(): void {
    if (!this.practice.active) return;
    this.practice.end();
    this.send({ type: 'voice.hold', on: false });
    this.syncListening();
  }

  /** The practice task to run for what was said or typed, or null (the step asks again). */
  private practiceHeard(text: string): string | null {
    const run = this.practice.heard(text);
    log.info(run ? 'practice: heard the practice line' : 'practice: heard something else; asking again');
    this.pushPractice();
    return run;
  }

  private pushPractice(): void {
    if (!this.practice.active) return;
    this.practice.listening(this.voice.addressed, this.voice.mode);
    const view = this.practice.view;
    const key = JSON.stringify(view);
    if (key === this.practiceSent) return;
    this.practiceSent = key;
    push(this.panels.onboarding, { kind: 'practice', view });
  }

  private setEndpointKey(ref: string, raw: string | null): void {
    if (!this.keys || !validKeyRef(ref)) return;
    const key = raw === null ? null : cleanKey(raw);
    if (raw !== null && !key) {
      this.toast('error', t('That doesn’t look like an API key'), t('Paste the whole key, without spaces.'));
      return;
    }
    if (!this.keys.set(ref, key)) {
      this.toast('error', t('Wayward couldn’t store the key'), process.platform === 'darwin' ? t('Wayward keeps API keys encrypted with your Keychain, and it isn’t available.') : t('Wayward keeps API keys encrypted for your Windows account, and that isn’t available.'));
      return;
    }
    log.info(key ? `stored API key ${ref}` : `removed API key ${ref}`);
    this.state.storedKeys = this.keys.names();
    this.send({ type: 'secrets.set', secrets: this.keys.all() });
    this.schedulePushState();
  }

  /** The stored API key of that name, for listing an endpoint's models. */
  storedKey(ref: unknown): string | undefined {
    return typeof ref === 'string' && validKeyRef(ref) ? this.keys?.get(ref) : undefined;
  }

  /**
   * A screen reader came or went. The agent cursor is drawn for sighted eyes
   * only, and its window pulled VoiceOver's cursor away mid-task, so it stays
   * off while one runs; core gets stricter about spoken answers.
   */
  private setScreenReader(on: boolean): void {
    if (this.state.screenReader === on) return;
    this.state.screenReader = on;
    log.info(`screen reader ${on ? 'on' : 'off'}`);
    this.send({ type: 'a11y.screenReader', on });
    this.syncOverlay();
    this.schedulePushState();
  }

  /** What to say aloud for a screen reader user at this point of a task, or null: only what needs them. */
  private spokenLine(): string | null {
    const v = this.view;
    const s = this.state.settings;
    switch (v.mode) {
      case 'confirming':
        return `Wayward needs your OK: ${v.headline}. Press ${speakCombo(s.approveHotkey)} to approve, or ${speakCombo(s.stopHotkey)} to decline.`;
      case 'asking':
        return `Wayward asks: ${v.headline} Press ${speakCombo(s.pushToTalk)}, then answer.`;
      case 'paused':
        return `Paused. Press ${speakCombo(s.pushToTalk)} to resume.`;
      case 'done':
        // Speak results already reads the summary.
        return s.speakResults ? null : `${v.ok ? 'Done' : 'Couldn’t finish'}: ${v.headline}`;
      case 'error':
        return `${v.headline}. ${v.detail}`;
      default:
        return null;
    }
  }

  private syncOverlay(): void {
    const on = this.state.settings.showAgentCursor && !this.state.screenReader;
    this.overlay.enabled = on;
    if (!on) this.overlay.clear();
  }

  setSettings(patch: Partial<Settings>): void {
    const clean = sanitizeSettingsPatch(patch);
    if (Object.keys(clean).length === 0) return;
    this.state.settings = { ...this.state.settings, ...clean };
    this.prefs.rememberSettings(this.state.settings);
    this.send({ type: 'settings.set', patch: clean });
    this.applyHotkeys();
    this.syncOverlay();
    this.schedulePushState();
  }

  private setPrefs(patch: Partial<AppPrefs>): void {
    const clean = sanitizePrefsPatch(patch);
    if (Object.keys(clean).length === 0) return;
    this.state.prefs = this.prefs.setPrefs(clean);
    if (clean.autoUpdate !== undefined) this.updater.setAutomatic(clean.autoUpdate);
    this.applyHotkeys();
    this.schedulePushState();
  }

  // ── Updates ───────────────────────────────────────────────────────────────

  /**
   * Wayward is doing or showing something that an update prompt or a restart
   * must not interrupt: a task (any phase), a card, a question, the entry
   * box, or the user talking to it.
   */
  private busy(): boolean {
    return !!this.task || !!this.card.request || !!this.asking || this.voice.addressed || !!this.voice.conversation || this.view.mode === 'entry';
  }

  private scheduleUpdateStep(ms: number): void {
    if (this.snapshot) return;
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      this.updateStep();
    }, ms);
  }

  /** Offer a ready update, or do the restart the user queued, once Wayward is idle and the HUD is hidden. */
  private updateStep(): void {
    const status = this.state.update;
    const step = nextUpdateStep({ status, promptedVersion: this.updatePrompted, busy: this.busy(), hudHidden: this.view.mode === 'hidden' });
    if (step === 'install') {
      log.info('Wayward is idle: restarting for the update now');
      void this.updater.install();
    } else if (step === 'prompt' && status.version) {
      this.updatePrompted = status.version;
      this.showUpdate('ready', status.version);
    }
    // 'wait': render() calls back when the HUD hides.
  }

  private showUpdate(phase: 'downloading' | 'ready', version: string): void {
    const notes = notesExcerpt(this.state.update.notes);
    this.render({
      ...this.blankView('update'),
      headline: phase === 'ready' ? t('Wayward {0} is ready to install', version) : t('Downloading Wayward {0}…', version),
      detail: phase === 'ready' ? t('Restart Wayward now, or it installs the next time Wayward quits.') : t('Wayward will offer to restart when it’s ready. Keep working meanwhile.'),
      update: { version, phase, notes },
      taskKey: `update:${phase}:${version}`,
    }, true);
    this.scheduleHide(phase === 'ready' ? PROMPT_VISIBLE_MS : DONE_HIDE_MS + 2000);
  }

  /** A short HUD note, only when it interrupts nothing (otherwise the tray and Settings carry the news). */
  private toast(mode: 'done' | 'error', headline: string, detail: string, action?: HudView['action']): void {
    if (this.busy() || !['hidden', 'done', 'error', 'update'].includes(this.view.mode)) return;
    this.render({ ...this.blankView(mode), ok: true, headline, detail, ...(action ? { action } : {}), ...(mode === 'done' ? { hideAt: Date.now() + FAIL_HIDE_MS } : {}), taskKey: `update-note:${Date.now()}` }, true);
    this.scheduleHide(mode === 'error' ? 9000 : FAIL_HIDE_MS);
  }

  private onManualUpdateResult(result: ManualResult): void {
    switch (result.kind) {
      case 'up-to-date':
        this.toast('done', t('Wayward {0} is up to date', this.state.version), '');
        return;
      case 'downloading':
        if (!this.busy() && ['hidden', 'done', 'error', 'update'].includes(this.view.mode)) this.showUpdate('downloading', result.version);
        return;
      case 'ready':
        // Asked again: offer it again even if "Later" was chosen.
        this.updatePrompted = null;
        this.scheduleUpdateStep(0);
        return;
      case 'failed':
        this.toast('error', t('Couldn’t check for updates'), result.message, { id: 'update-check', label: t('Try Again') });
        return;
      case 'unsupported':
        this.toast('error', t('Wayward can’t update itself here'), this.state.update.unsupported ? unsupportedReasonText(this.state.update.unsupported) : result.message);
        return;
    }
  }

  /**
   * WaywardDriver registered from the DMG or a translocated copy runs from a path that goes
   * away, and macOS then won't let its Accessibility and Screen Recording switches turn on.
   */
  private async offerMoveToApplications(): Promise<void> {
    log.warn(`driver setup refused: running from ${process.execPath}`);
    const r = await dialog.showMessageBox({
      type: 'warning',
      message: t('Move Wayward to Applications first'),
      detail: t('Wayward is running from its disk image or a temporary copy. WaywardDriver set up from here stops working once that goes away, and macOS won’t let you turn its permissions on. Wayward moves itself to Applications and opens again.'),
      buttons: [t('Move to Applications'), t('Cancel')],
      defaultId: 0,
      cancelId: 1,
    });
    if (r.response !== 0) return;
    try {
      app.moveToApplicationsFolder();
    } catch (error) {
      log.warn(`moveToApplicationsFolder: ${(error as Error).message}`);
      dialog.showErrorBox(t('Couldn’t move Wayward'), t('Drag Wayward into your Applications folder, open it from there, and run setup again.'));
    }
  }

  /** Restart to Update: now if Wayward is idle, otherwise once the task is over. True if it is quitting. */
  private restartToUpdate(): boolean {
    const status = this.state.update;
    const what = restartRequest({ status, busy: this.busy() });
    if (what === 'install') {
      void this.updater.install();
      return true;
    }
    if (what === 'queue') {
      // Clicking again while queued takes it back.
      this.updater.queueInstall(!status.installQueued);
      log.info(status.installQueued ? 'update restart no longer queued' : 'update restart queued until Wayward is idle');
    }
    return false;
  }

  private openReleaseNotes(): void {
    const url = this.state.update.releaseUrl;
    // Only the release page the updater built (github.com/alecjhalpin/Wayward/releases/…).
    if (url && /^https:\/\/github\.com\/alecjhalpin\/Wayward\/releases(\/tag\/v[0-9A-Za-z.+-]+)?$/.test(url)) void shell.openExternal(url);
  }

  private setLogin(on: boolean): void {
    try {
      app.setLoginItemSettings({ openAtLogin: on });
    } catch (error) {
      log.warn('setLoginItemSettings failed', error);
    }
    this.state.openAtLogin = safeLoginItem();
    this.schedulePushState();
  }

  private finishOnboarding(): void {
    this.setSettings({ onboarded: true });
    const win = this.panels.onboarding;
    if (win && !win.isDestroyed()) win.close();
    const hk = this.hotkeyLabels();
    this.render({
      ...this.blankView('done'),
      ok: true,
      headline: hk.wake ? t('You’re all set. Say “{0}, …” whenever you need something.', hk.wake) : t('You’re all set. Press {0} and say what you want.', hk.ptt),
      meta: t('Or press {0} to type', hk.entry),
      taskKey: `welcome:${Date.now()}`,
      hideAt: Date.now() + 4500,
    });
    this.scheduleHide(4500);
  }

  private about(): void {
    app.setAboutPanelOptions({
      applicationName: t('Wayward'),
      applicationVersion: app.getVersion(),
      version: this.link.mock ? t('demo mode') : '',
      copyright: 'Your computer. Your AI. Your rules.',
      credits: [
        t('Local, open-source, voice-driven desktop agent.'),
        t('Everything runs on {0}. No account, no telemetry.', thisComputer()),
        '',
        t('Wayward is licensed under the Apache License 2.0.'),
        'Based on Kelpie by the Kelpie contributors.',
        '',
        t('Speech recognition: NVIDIA Parakeet TDT 0.6B v2 and v3 (and 110M), CC-BY-4.0; Dolphin small (DataoceanAI) and Qwen3-ASR 0.6B, Apache-2.0; via sherpa-onnx.'),
        t('Voice match: NVIDIA TitaNet small, Apache-2.0, via sherpa-onnx.'),
        t('Language models: Qwen, Apache-2.0.'),
        t('Inference: llama.cpp, MIT. Speech runtime: sherpa-onnx, Apache-2.0.'),
      ].join('\n'),
    });
    app.focus({ steal: true });
    app.showAboutPanel();
  }

  private diagnostics(): string {
    const redacted = {
      ...this.state,
      settings: { ...this.state.settings, endpoint: this.state.settings.endpoint ? { ...this.state.settings.endpoint, url: providerById(this.state.settings.endpoint.provider)?.url === this.state.settings.endpoint.url ? this.state.settings.endpoint.url : '<redacted>', apiKeyRef: this.state.settings.endpoint.apiKeyRef ? '<set>' : undefined } : null, denyApps: `${this.state.settings.denyApps.length} apps` },
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      electron: process.versions.electron,
      displays: screen.getAllDisplays().map((d) => ({ bounds: d.bounds, scale: d.scaleFactor })),
    };
    const tail = tailLog(32 * 1024)
      .split('\n')
      .map((line) => line.replace(/\/Users\/[^/\s]+/g, '/Users/<me>').replace(/([A-Za-z]:\\Users\\)[^\\\s]+/g, '$1<me>'))
      .join('\n');
    return `Wayward diagnostics\n\n${JSON.stringify(redacted, null, 2)}\n\n--- app.log (tail) ---\n${tail}`;
  }

  // ── Debug hooks for the snapshot tour ─────────────────────────────────────

  debugOpenEntry(): void {
    this.openEntry();
  }

  debugReset(): void {
    this.task = null;
    this.asking = null;
    this.voice.addressed = false;
    const pending = this.card.request;
    if (pending) this.closeConfirm(pending.confirmId, false, 'stopped');
    this.overlay.clear();
    this.hideHud();
  }

  /** Snapshots: pretend always-listening is on and a conversation is open (no mic). */
  debugHearing(on: boolean): void {
    this.voice.mode = on ? 'ambient' : 'off';
    this.voice.conversation = on;
    this.render({});
  }

  debugToggled(on: boolean): void {
    this.render({ toggled: on });
  }

  debugPermissionError(): void {
    this.render({ ...this.blankView('error'), headline: t('Screen Recording is off'), detail: t('Wayward can’t see the window it’s working in.'), meta: t('stopped before the first step'), action: { id: 'open-permissions', label: t('Fix in Settings') } });
  }

  debugError(headline: string, detail: string): void {
    this.render({ ...this.blankView('error'), headline, detail, action: { id: 'restart-core', label: t('Restart Engine') } });
  }
}

function micDeniedHint(): string {
  return process.platform === 'win32'
    ? t('Turn on “Let desktop apps access your microphone” in Settings › Privacy & security › Microphone, or type with ')
    : t('Allow Wayward in System Settings › Privacy & Security › Microphone, or type with ');
}

function safeLoginItem(): boolean {
  try {
    return app.getLoginItemSettings().openAtLogin;
  } catch {
    return false;
  }
}

const AUTONOMY = ['ask', 'auto', 'full'];
const SPEED = ['deliberate', 'balanced', 'fast'];
const TIERS = ['compact', 'standard', 'pro', 'max'];

/** Only known keys with the right types reach core. */
export function sanitizeSettingsPatch(patch: Partial<Settings>): Partial<Settings> {
  const out: Partial<Settings> = {};
  if (!patch || typeof patch !== 'object') return out;
  const p = patch as Record<string, unknown>;
  if (typeof p.autonomy === 'string' && AUTONOMY.includes(p.autonomy)) out.autonomy = p.autonomy as Settings['autonomy'];
  if (typeof p.speed === 'string' && SPEED.includes(p.speed)) out.speed = p.speed as Settings['speed'];
  for (const key of ['pushToTalk', 'stopHotkey', 'approveHotkey'] as const) {
    const v = p[key];
    if (typeof v === 'string' && !validateCombo(v)) out[key] = v;
  }
  if (p.tierOverride === null || (typeof p.tierOverride === 'string' && TIERS.includes(p.tierOverride))) out.tierOverride = p.tierOverride as Settings['tierOverride'];
  if (p.endpoint === null) out.endpoint = null;
  else if (p.endpoint && typeof p.endpoint === 'object') {
    const e = p.endpoint as Record<string, unknown>;
    if (typeof e.url === 'string' && /^https?:\/\//i.test(e.url) && typeof e.model === 'string' && (e.role === 'escalation' || e.role === 'primary')) {
      out.endpoint = { url: e.url.slice(0, 500), model: e.model.slice(0, 200), role: e.role, ...(typeof e.apiKeyRef === 'string' && e.apiKeyRef ? { apiKeyRef: e.apiKeyRef.slice(0, 200) } : {}), ...(e.vision === true ? { vision: true } : {}), ...(typeof e.provider === 'string' && providerById(e.provider) ? { provider: e.provider } : {}) };
    }
  }
  // Bundle ids on macOS; image names on Windows ("notepad.exe"), which may hold spaces and parentheses.
  const appId = process.platform === 'win32' ? /^[\w .()+-]{1,200}$/ : /^[\w.-]{1,200}$/;
  if (Array.isArray(p.denyApps)) out.denyApps = p.denyApps.filter((x): x is string => typeof x === 'string' && appId.test(x)).slice(0, 500);
  if (Array.isArray(p.allowedUrlSchemes)) {
    out.allowedUrlSchemes = p.allowedUrlSchemes
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.toLowerCase().replace(/:.*$/, ''))
      .filter((x) => /^[a-z][a-z0-9+.-]{0,40}$/.test(x) && !['javascript', 'file', 'data', 'vbscript'].includes(x))
      .slice(0, 100);
  }
  if (typeof p.wakeWord === 'string') {
    // Core cleans it further (cleanWakeWord); here keep it short, printable and non-empty.
    const w = p.wakeWord.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
    if (w) out.wakeWord = w;
  }
  for (const key of ['speakResults', 'memoryEnabled', 'showAgentCursor', 'alwaysSendScreen', 'onboarded', 'alwaysListening'] as const) {
    if (typeof p[key] === 'boolean') out[key] = p[key] as boolean;
  }
  if (typeof p.auditRetentionDays === 'number' && Number.isFinite(p.auditRetentionDays)) {
    out.auditRetentionDays = Math.max(1, Math.min(365, Math.round(p.auditRetentionDays)));
  }
  return out;
}

export { push };
