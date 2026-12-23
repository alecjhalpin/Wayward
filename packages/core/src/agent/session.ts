// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * One task, end to end (PLAN §5.9): fast path or pilot loop, every action
 * through the deterministic classifier, confirmation when needed, driver
 * execution, settle, diff, repeat.
 */

import crypto from 'node:crypto';
import type {
  AppInfo,
  AXNode,
  ConfirmRequest,
  CoreEvent,
  RiskClass,
  ScriptInfo,
  Settings,
  Snapshot,
  StepReport,
  TaskPhase,
} from '@wayward/protocol';
import { DriverError, type Driver } from '@wayward/driver-client';
import { actionGrammar, formatAction, MAX_ACTIONS_PER_TURN, OBSERVING_KINDS, ParseError, parseTurn, type Action, type Turn } from '../dsl/actions.ts';
import { newChatSession, type ChatMessage, type ChatResponse } from '../models/chat.ts';
import type { Profile } from '../models/profiles.ts';
import { compactObservation, diffObservation, formatFindResults, sameObservation, type DiffResult } from '../observe/observe.ts';
import { classify, decide, type Decision, type SafetyContext } from '../safety/classify.ts';
import { FLOOR_APPS, SENSITIVE_APPS } from '../safety/lists.ts';
import { resolveApp } from './apps.ts';
import { currentOS, onDenyList } from '../platform.ts';
import { matchFastPath } from './fastpath.ts';
import { firstUserMessage, NOT_FOR_ME, resultsMessage, systemPrompt, withImage, type StepResult } from './prompt.ts';

export interface PilotCall {
  messages: ChatMessage[];
  grammar?: string;
  thinking?: boolean;
  maxTokens: number;
  signal: AbortSignal;
  /** The conversation id (`newChatSession()`) for gateways that route by it. */
  session?: string;
  onText?: (delta: string, soFar: string) => void;
}

export interface Pilot {
  readonly vision: boolean;
  complete(call: PilotCall): Promise<ChatResponse>;
}

export interface AuditEntry {
  taskId: string;
  at: string;
  kind: 'request' | 'action' | 'outcome';
  request?: string;
  action?: string;
  app?: string;
  risk?: RiskClass;
  verdict?: string;
  outcome?: string;
  detail?: string;
}

export interface SessionDeps {
  driver: Driver;
  pilot: Pilot | null;
  profile: Profile;
  settings: () => Settings;
  scripts: ScriptInfo[];
  emit: (event: CoreEvent) => void;
  confirm: (req: ConfirmRequest, signal: AbortSignal) => Promise<boolean>;
  /** A screen reader is running: its navigation keys are not the user taking over. */
  screenReader?: () => boolean;
  audit: (entry: AuditEntry) => void;
  memory: () => string | null;
  /** The user's language (English name) when it isn't English: the pilot writes to them in it. */
  language?: () => string | null;
  protectedPaths: string[];
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
}

export interface TaskOutcome {
  taskId: string;
  ok: boolean;
  summary: string;
  steps: number;
  elapsedMs: number;
  turns: number;
  promptTokens: number;
  evaluatedTokens: number;
  fastPath: string | null;
  /** The words were talk to someone else (overheard, and the pilot said so): nothing was done. */
  notForMe?: boolean;
}

const SETTLE = {
  deliberate: { quietMs: 400, timeoutMs: 4000 },
  balanced: { quietMs: 250, timeoutMs: 3000 },
  fast: { quietMs: 150, timeoutMs: 2500 },
} as const;

/**
 * How long a pointer action waits after the agent cursor starts to glide, so the
 * click lands about when the cursor does (the overlay's glide is capped at 220 ms).
 */
const CURSOR_LEAD_MS = { deliberate: 220, balanced: 150, fast: 80 } as const;

/** Actions aimed at an element on screen: it is scrolled into view first if it lies outside its window. */
const POINTED_KINDS = new Set<Action['kind']>(['press', 'context', 'set', 'select', 'drag']);

/** Roles that scroll their children: an out-of-view row is scrolled into view through these. */
const SCROLLABLE_ROLES = new Set(['AXOutline', 'AXList', 'AXTable', 'AXBrowser', 'AXGrid', 'AXScrollArea', 'AXWebArea']);

const MAX_TURNS = 40;
/** Roles that never take typed text: `set` on them is a pilot mistake. */
const NOT_EDITABLE = new Set(['AXRow', 'AXCell', 'AXButton', 'AXLink', 'AXStaticText', 'AXImage', 'AXMenuItem', 'AXMenuBarItem', 'AXRadioButton', 'AXCheckBox', 'AXTab', 'AXOutline', 'AXTable', 'AXList', 'AXToolbar', 'AXWindow']);
/** How long a question to the user stays open before the task ends. */
const ASK_TIMEOUT_MS = 5 * 60_000;
const MAX_TASK_MS = 15 * 60_000;

class StopSignal extends Error {
  constructor() {
    super('stopped');
  }
}

export class TaskSession {
  readonly taskId = crypto.randomUUID();
  /** Sent with every pilot call of this task, so a gateway keeps one conversation together. */
  readonly chatSession: string;
  readonly request: string;
  private deps: SessionDeps;
  private abort = new AbortController();
  private paused = false;
  /** Times the task was paused: a turn planned before a pause is not carried on after it. */
  private pauses = 0;
  private resumeWaiters: (() => void)[] = [];
  private answerWaiter: ((text: string) => void) | null = null;
  private known = new Map<number, AXNode>();
  /** The app (pid) each known id was read from: an id from another app is never acted on. */
  private knownPid = new Map<number, number>();
  /** Ids whose frame was read since the UI last changed: only these are drawn on screen. */
  private freshFrames = new Set<number>();
  private snapshot: Snapshot | null = null;
  /** Set when an action may have changed the UI since `snapshot` was read. */
  private stale = false;
  private shown: Set<number> | undefined;
  private sensitive = new Set<string>();
  private lastLook: { region: [number, number, number, number]; width: number; height: number } | null = null;
  private pendingImage: string | null = null;
  private confirming = false;
  private ignoreActivityUntil = 0;
  private steps = 0;
  private floorHits = 0;
  /** Windows: actions refused because the app runs as administrator. */
  private blockedHits = 0;
  private phase: TaskPhase = 'idle';
  private started = performance.now();
  private now: Date | undefined;
  private previous: string | null;
  private readonly overheard: boolean;

  /**
   * `previous`: the task just before, for follow-ups ("now reply to her").
   * `overheard`: spoken in a conversation without the name; the pilot may
   * decide it was talk to someone else.
   * `chatSession`: the conversation id that warming and speculation already
   * used for this command, so the task continues it; a new one otherwise.
   */
  constructor(deps: SessionDeps, request: string, opts: { now?: Date; previous?: string | null; overheard?: boolean; chatSession?: string } = {}) {
    this.chatSession = opts.chatSession ?? newChatSession();
    this.deps = deps;
    this.request = request.trim();
    this.now = opts.now;
    this.previous = opts.previous ?? null;
    this.overheard = !!opts.overheard;
  }

  /**
   * The first pilot call: system prompt, context, a fresh observation, then
   * the request. Shared by run() and by speculation, which must build the
   * identical call for its reply to be reused.
   */
  async firstTurn(pilot: Pilot): Promise<{ messages: ChatMessage[]; grammar: string; snapshot: Snapshot }> {
    // The app list does not depend on the observation: ask for both at once.
    const runningP = this.deps.driver.call('apps.list', {}).catch(() => [] as AppInfo[]);
    const snap = await this.observe().catch(async (error: unknown) => {
      await runningP;
      throw error;
    });
    const running = await runningP;
    const every = this.screenEveryTurn(pilot);
    const shot = every ? await this.capture() : null;
    let text = firstUserMessage({
      request: this.request,
      now: this.now ?? new Date(),
      runningApps: running.filter((a) => !a.hidden).slice(0, 12).map((a) => (a.active ? `${a.name} (front)` : a.name)),
      memory: this.deps.memory(),
      language: this.deps.language?.() ?? null,
      observation: this.observationText(snap),
      previous: this.previous,
      overheard: this.overheard,
    });
    // Said here, not in the system prompt, so toggling it keeps the cached system KV.
    if (every) text = `${SCREEN_EVERY_TURN_NOTE}\n${text}`;
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt({ vision: pilot.vision, scripts: this.deps.scripts }) },
      { role: 'user', content: withImage(text, shot?.jpegBase64 ?? null) },
    ];
    return { messages, grammar: actionGrammar({ vision: pilot.vision }), snapshot: snap };
  }

  /** Settings › "Show the model the screen every step", when the pilot can read images. */
  private screenEveryTurn(pilot: Pilot): boolean {
    return pilot.vision && this.deps.settings().alwaysSendScreen === true;
  }

  get currentPhase(): TaskPhase {
    return this.phase;
  }

  get signal(): AbortSignal {
    return this.abort.signal;
  }

  stop(): void {
    this.abort.abort();
    for (const w of this.resumeWaiters.splice(0)) w();
  }

  pause(reason = 'You took over'): void {
    if (this.paused || this.abort.signal.aborted) return;
    this.paused = true;
    this.pauses += 1;
    this.setPhase('paused', reason);
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.ignoreActivityUntil = Date.now() + 800;
    this.setPhase('acting', 'Resuming');
    for (const w of this.resumeWaiters.splice(0)) w();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** The task asked the user something and is waiting for the answer. */
  get awaitingAnswer(): boolean {
    return this.answerWaiter !== null;
  }

  /**
   * The user spoke while the task runs: steer it. A model call in flight is
   * dropped so the next one sees the words; actions planned before them are
   * skipped. The words reach the model as the user's; the safety classifier
   * judges every action the same as ever.
   */
  steer(text: string): void {
    const t = text.trim();
    if (!t || this.abort.signal.aborted || this.ended) return;
    this.steers.push(t);
    this.said.push(t);
    this.holdUntil = 0;
    // Paused (the user took over, or said "pause"): new words mean carry on with them.
    // Without this the task sat paused, showing "Got it", until the hotkey was pressed.
    if (this.paused) {
      this.paused = false;
      this.ignoreActivityUntil = Date.now() + 800;
      for (const w of this.resumeWaiters.splice(0)) w();
    }
    // The latest words are what the user sees as the request now.
    this.deps.emit({ type: 'task.request', taskId: this.taskId, text: t });
    this.deps.log('info', 'task: steered by the user');
    this.setPhase('thinking', `Got it: ${t.length > 60 ? `${t.slice(0, 59)}…` : t}`);
    this.turnAbort?.abort();
  }

  private steers: string[] = [];
  /** Everything the user said to steer this task, in order. */
  private said: string[] = [];

  /** What the user asked most recently: the request, or the latest steer. */
  get latestRequest(): string {
    return this.said.at(-1) ?? this.request;
  }
  private turnAbort: AbortController | null = null;

  /** Queued steering as one line for the model, or null. */
  private takeSteers(): string | null {
    if (!this.steers.length) return null;
    const said = this.steers.map((s) => `"${s}"`).join(' then ');
    this.steers = [];
    return `The user just said: ${said}. It overrides your plan: if it changes the task, do it their way; if it asks for something new, do that now. Ignore it only if it is plainly not meant for you.`;
  }

  /**
   * Words the user said that the task never got to (it ended first). The task
   * is over: later steering is not kept. Wayward runs these as the next command.
   */
  takeUnheard(): string[] {
    this.ended = true;
    return this.steers.splice(0);
  }
  private ended = false;

  answer(text: string): boolean {
    if (!this.answerWaiter) return false;
    this.answerWaiter(text);
    this.answerWaiter = null;
    return true;
  }

  /** Ignore real-user activity briefly (hotkeys, approvals). */
  suppressActivity(ms: number): void {
    this.ignoreActivityUntil = Math.max(this.ignoreActivityUntil, Date.now() + ms);
  }

  /** End a long suppression early: from `ms` from now, real-user activity counts again. */
  endSuppression(ms = 0): void {
    this.ignoreActivityUntil = Math.min(this.ignoreActivityUntil, Date.now() + ms);
  }

  private setPhase(phase: TaskPhase, detail?: string): void {
    this.phase = phase;
    this.deps.emit({ type: 'task.phase', taskId: this.taskId, phase, detail });
  }

  private checkStop(): void {
    if (this.abort.signal.aborted) throw new StopSignal();
    if (performance.now() - this.started > MAX_TASK_MS) throw new Error('the task took longer than 15 minutes');
  }

  private async waitIfPaused(): Promise<void> {
    while ((this.paused || performance.now() < this.holdUntil) && !this.abort.signal.aborted) {
      if (this.paused) await new Promise<void>((r) => this.resumeWaiters.push(r));
      else await new Promise<void>((r) => setTimeout(r, Math.min(50, this.holdUntil - performance.now())));
    }
    this.checkStop();
  }

  /**
   * The user started talking over the task: take no further action for a
   * moment (they are probably steering it). Released by steer() or release().
   */
  hold(ms = 5000): void {
    if (this.abort.signal.aborted) return;
    this.holdUntil = performance.now() + ms;
  }

  release(): void {
    this.holdUntil = 0;
  }

  private holdUntil = 0;

  // ── Observation ───────────────────────────────────────────────────────────

  private async observe(): Promise<Snapshot> {
    const front = await this.deps.driver.call('apps.frontmost', {});
    if (front && (FLOOR_APPS.has(front) || onDenyList(this.deps.settings().denyApps, front))) {
      const snap: Snapshot = { snapshotId: -1, app: front, window: { title: '(not read)', frame: [0, 0, 0, 0] }, focusedId: null, nodes: [], truncated: false, elapsedMs: 0 };
      this.freshFrames = new Set();
      this.snapshot = snap;
      this.stale = false;
      return snap;
    }
    const snap = await this.deps.driver.call('ax.snapshot', { scope: 'window', maxNodes: this.deps.profile.observationTokens > 1500 ? 700 : 400, viewportOnly: true });
    this.freshFrames = new Set();
    for (const n of snap.nodes) this.remember(n, snap.app.pid);
    if (SENSITIVE_APPS.has(snap.app) && snap.nodes.length > 0) this.sensitive.add(snap.app.bundleId);
    this.snapshot = snap;
    this.stale = false;
    return snap;
  }

  private remember(n: AXNode, pid: number | undefined): void {
    this.known.set(n.id, n);
    if (pid != null) this.knownPid.set(n.id, pid);
    this.freshFrames.add(n.id);
  }

  /**
   * Before acting on element ids: if the UI may have changed since the last
   * read, read it again (a fresh frame for the cursor and highlight, and a
   * current state for the classifier), and refuse ids read from an app that is
   * no longer the one in front. Without this a turn like `open_app Finder` then
   * `press #15` pressed #15 in the app that was in front before.
   */
  private async ensureCurrent(ids: number[]): Promise<string | null> {
    if (!ids.length) return null;
    if (this.stale || !this.snapshot) await this.observe();
    const front = this.snapshot!.app;
    for (const id of ids) {
      const pid = this.knownPid.get(id);
      if (pid != null && pid !== front.pid) {
        return `#${id} was read from another app, and ${front.name} is in front now; use an id from the latest observation`;
      }
    }
    return null;
  }

  /** Whether a node's center lies inside the front window (a row scrolled out of view can lie above it). */
  private inWindow(node: AXNode): boolean {
    const w = this.snapshot?.window?.frame;
    if (!w || w[2] <= 0 || w[3] <= 0) return true;
    // Menus and popovers legitimately open outside their window.
    if (/^AX(Menu|Popover|PopUpButton)/.test(node.role)) return true;
    const c = this.center(node.frame);
    return node.frame[2] > 0 && node.frame[3] > 0 && c.x >= w[0] && c.x <= w[0] + w[2] && c.y >= w[1] && c.y <= w[1] + w[3];
  }

  /**
   * A target whose center is outside its window (scrolled out of a list, a sidebar row above the
   * visible area) is scrolled into view and read again before Wayward draws or acts on it. Without
   * this, the cursor and box were drawn over whatever window sat there, and a press that fell back
   * to a click was refused as covered.
   */
  private async bringIntoView(id: number): Promise<string | null> {
    let node = this.known.get(id);
    if (!node || this.inWindow(node)) return null;
    const d = this.deps.driver;
    try {
      await d.call('ax.perform', { id, fp: node.fp, action: 'ScrollToVisible' });
      this.stale = true;
      await this.settle();
      await this.observe();
      node = this.known.get(id);
      if (!node || this.inWindow(node)) return null;
    } catch (error) {
      // macOS refuses ScrollToVisible on many rows (System Settings' sidebar): scroll the list instead.
      this.deps.log('debug', `scroll into view #${id}: ${(error as Error).message}`);
    }
    const list = node ? this.scrollContainer(node) : null;
    if (list) {
      for (let tries = 0; tries < 4 && node && !this.inWindow(node); tries++) {
        const w = this.snapshot?.window?.frame;
        if (!w) break;
        const above = this.center(node.frame).y < w[1];
        try {
          await d.call('ax.scroll', { id: list.id, direction: above ? 'up' : 'down', amount: 3 });
        } catch (error) {
          this.deps.log('debug', `scroll #${list.id}: ${(error as Error).message}`);
          break;
        }
        this.stale = true;
        await this.settle();
        await this.observe();
        const before = node.frame[1];
        node = this.known.get(id);
        // Not in the new reading (its frame is from an older one), or the scroll did not move it: stop.
        if (!node || !this.freshFrames.has(id) || node.frame[1] === before) break;
      }
      if (node && this.freshFrames.has(id) && this.inWindow(node)) return null;
    }
    const where = list ? ` in #${list.id} ${list.role.replace(/^AX/, '').toLowerCase()}${list.label ? ` "${list.label}"` : ''}` : '';
    return `#${id} is scrolled out of view${where}; scroll ${list ? `#${list.id}` : 'to it'} first`;
  }

  /**
   * The part of a node that can be seen: clipped to its scrolling list and its window. A list row
   * can report the list's full scroll width (1013 px wide with 465 visible in Explorer), and its
   * box and center then fell on the preview pane beside the list.
   */
  private visibleFrame(node: AXNode): [number, number, number, number] {
    let [x1, y1, w, h] = node.frame;
    let x2 = x1 + w;
    let y2 = y1 + h;
    const clips = [this.scrollContainer(node)?.frame, this.snapshot?.window?.frame];
    for (const c of clips) {
      if (!c || c[2] <= 0 || c[3] <= 0) continue;
      const nx1 = Math.max(x1, c[0]);
      const ny1 = Math.max(y1, c[1]);
      const nx2 = Math.min(x2, c[0] + c[2]);
      const ny2 = Math.min(y2, c[1] + c[3]);
      if (nx2 <= nx1 || ny2 <= ny1) continue; // no overlap: keep what we have rather than draw nothing
      [x1, y1, x2, y2] = [nx1, ny1, nx2, ny2];
    }
    return [x1, y1, x2 - x1, y2 - y1];
  }

  /** The nearest scrollable list or area holding a node, from the parents in the latest observation. */
  private scrollContainer(node: AXNode): AXNode | null {
    let cur = node.parent != null ? this.known.get(node.parent) : undefined;
    for (let depth = 0; cur && depth < 30; depth++) {
      if (SCROLLABLE_ROLES.has(cur.role)) return cur;
      cur = cur.parent != null ? this.known.get(cur.parent) : undefined;
    }
    return null;
  }

  private async cursorLead(): Promise<void> {
    if (!this.deps.settings().showAgentCursor) return;
    await sleep(CURSOR_LEAD_MS[this.deps.settings().speed] ?? CURSOR_LEAD_MS.balanced);
  }

  private observationText(snap: Snapshot): string {
    if (snap.snapshotId === -1) return `App: ${snap.app.name} (${snap.app.bundleId}) · Wayward does not read or act in this app.`;
    const obs = compactObservation(snap, { maxTokens: this.deps.profile.observationTokens });
    this.shown = obs.shown;
    return obs.text;
  }

  private diffText(prev: Snapshot | null, next: Snapshot): DiffResult {
    if (next.snapshotId === -1) return { text: `Now: ${this.observationText(next)}`, tokens: 20, full: true, changed: 0, shown: new Set() };
    const d = diffObservation(prev, next, { maxTokens: this.deps.profile.observationTokens, prevShown: this.shown });
    this.shown = d.shown;
    return d;
  }

  private async settle(): Promise<void> {
    const s = SETTLE[this.deps.settings().speed];
    try {
      await this.deps.driver.call('screen.settle', { quietMs: s.quietMs, timeoutMs: s.timeoutMs });
    } catch (error) {
      this.deps.log('debug', `settle: ${(error as Error).message}`);
      await sleep(s.quietMs);
    }
  }

  // ── Safety + execution ────────────────────────────────────────────────────

  private safetyContext(extra: Partial<SafetyContext> = {}): SafetyContext {
    const settings = this.deps.settings();
    return {
      // Every word the user said for this task: a site named while steering counts as named.
      request: [this.request, ...this.said].join('\n'),
      snapshot: this.snapshot,
      frontmost: this.snapshot?.app ?? null,
      lookup: (id) => this.known.get(id),
      autonomy: settings.autonomy,
      denyApps: settings.denyApps,
      allowedUrlSchemes: settings.allowedUrlSchemes,
      scripts: this.deps.scripts,
      sensitiveSources: this.sensitive,
      protectedPaths: this.deps.protectedPaths,
      ...extra,
    };
  }

  private center(frame: [number, number, number, number]): { x: number; y: number } {
    return { x: Math.round(frame[0] + frame[2] / 2), y: Math.round(frame[1] + frame[3] / 2) };
  }

  private showTarget(node: AXNode | undefined, label: string, click: boolean): void {
    // A frame read before the UI last changed may point at the wrong place (scrolled, moved), and one
    // outside its window would be drawn over another app: draw nothing then.
    if (!node || !this.deps.settings().showAgentCursor || !this.freshFrames.has(node.id) || !this.inWindow(node)) return;
    const frame = this.visibleFrame(node);
    const [x, y, w, h] = frame;
    if (w <= 0 || h <= 0) return;
    const c = this.center(frame);
    this.deps.emit({ type: 'overlay.cursor', x: c.x, y: c.y, label, click });
    this.deps.emit({ type: 'overlay.highlight', rect: [x, y, w, h], label: node.label ?? undefined, ttlMs: 900 });
  }

  /** Resolution that must happen before classification: hit-testing and app lookup. */
  private async preResolve(action: Action): Promise<{ extra: Partial<SafetyContext>; point?: { x: number; y: number }; bundleId?: string; error?: string }> {
    const d = this.deps.driver;
    if (action.kind === 'click_point') {
      if (!this.lastLook) return { extra: {}, error: 'coordinates need a screenshot first: use look' };
      const { region, width, height } = this.lastLook;
      const point = { x: Math.round(region[0] + (action.x * region[2]) / width), y: Math.round(region[1] + (action.y * region[3]) / height) };
      const hit = await d.call('ax.elementAt', point);
      return { extra: { hit }, point };
    }
    if (action.kind === 'click_target') {
      const grounded = await this.ground(action.description);
      if (!grounded) return { extra: {}, error: `could not find "${action.description}" on screen` };
      const hit = await d.call('ax.elementAt', grounded);
      return { extra: { hit }, point: grounded };
    }
    if (action.kind === 'open_app') {
      const running = await d.call('apps.list', {}).catch(() => [] as AppInfo[]);
      const resolved = await resolveApp(action.app, running, () => d.call('apps.installed', {}));
      if (!resolved) return { extra: {}, error: `no app called "${action.app}" is installed` };
      return { extra: { resolvedBundleId: resolved.bundleId, resolvedExe: resolved.exe }, bundleId: resolved.bundleId };
    }
    return { extra: {} };
  }

  /** Locates a described target: AX search first, then vision grounding. */
  private async ground(description: string): Promise<{ x: number; y: number } | null> {
    try {
      const found = await this.deps.driver.call('ax.find', { query: description, maxResults: 3 });
      const top = found.nodes[0];
      if (top && top.frame[2] > 0) {
        for (const n of found.nodes) this.remember(n, this.snapshot?.app.pid);
        return this.center(top.frame);
      }
    } catch (error) {
      this.deps.log('debug', `ground find: ${(error as Error).message}`);
    }
    const pilot = this.deps.pilot;
    if (!pilot?.vision) return null;
    const shot = await this.capture();
    if (!shot) return null;
    const reply = await pilot.complete({
      messages: [
        { role: 'system', content: 'You locate UI elements in screenshots. Reply with "x,y" in image pixel coordinates of the center of the element, or "none".' },
        { role: 'user', content: withImage(`Element: ${description}`, shot.jpegBase64) },
      ],
      grammar: 'root ::= ([0-9]{1,5} "," [0-9]{1,5}) | "none"',
      maxTokens: 16,
      signal: this.abort.signal,
      session: this.chatSession,
    });
    const m = /^(\d+),(\d+)$/.exec(reply.text.trim());
    if (!m) return null;
    const [rx, ry, rw, rh] = shot.region;
    return { x: Math.round(rx + (Number(m[1]) * rw) / shot.width), y: Math.round(ry + (Number(m[2]) * rh) / shot.height) };
  }

  private async capture(): Promise<{ jpegBase64: string; width: number; height: number; region: [number, number, number, number] } | null> {
    try {
      const maxDimension = Math.round(Math.sqrt(this.deps.profile.pilot.maxImageTokens) * 28);
      const shot = await this.deps.driver.call('screen.capture', { window: 'frontmost', maxDimension, quality: 0.7 });
      this.lastLook = { region: shot.region, width: shot.width, height: shot.height };
      return shot;
    } catch (error) {
      this.deps.log('warn', `capture: ${(error as Error).message}`);
      return null;
    }
  }

  private async confirm(decision: Decision, action: Action): Promise<boolean> {
    const req: ConfirmRequest = {
      confirmId: crypto.randomUUID(),
      taskId: this.taskId,
      risk: decision.risk,
      title: decision.effect.length > 2 ? capitalize(decision.effect) : formatAction(action),
      facts: decision.facts,
      request: this.latestRequest,
      verb: decision.verb ?? 'yes',
      countdownSec: decision.countdownSec,
      app: this.snapshot?.app,
    };
    this.confirming = true;
    this.setPhase('confirming', req.title);
    try {
      return await this.deps.confirm(req, this.abort.signal);
    } finally {
      this.confirming = false;
      this.ignoreActivityUntil = Date.now() + 1200;
    }
  }

  /**
   * An AX press can report success and do nothing: web content, SwiftUI rows and sidebars, and
   * UIA selection items that select without opening often ignore it, and the pilot then spends a
   * whole turn finding out before it tries a click. So after an AX press, read the window again;
   * if nothing at all changed, click the element instead. Only for local-risk presses: a press
   * whose effect is just slow to show would fire twice, which is harmless only when it is local.
   */
  private async pressVerified(id: number, node: AXNode | undefined, risk: RiskClass): Promise<{ ok: boolean; detail?: string }> {
    const d = this.deps.driver;
    let before = this.snapshot;
    if (risk === 'local' && (this.stale || !before)) before = await this.observe().catch(() => null);
    this.stale = true;
    const r = await d.call('ax.perform', { id, fp: node?.fp });
    if (r.method === 'click') return { ok: true, detail: 'pressed by clicking' };
    if (r.blocked || !before || before.snapshotId === -1) return { ok: true };
    await this.settle();
    let after: Snapshot;
    try {
      after = await this.observe();
    } catch {
      return { ok: true };
    }
    if (!sameObservation(before, after)) return { ok: true };
    if (risk !== 'local') return { ok: true, detail: 'the press changed nothing visible; if it should have, click it instead' };
    if (!this.known.has(id)) return { ok: true };
    this.stale = true;
    await d.call('ax.perform', { id, fp: node?.fp, click: true });
    return { ok: true, detail: 'the press changed nothing, so Wayward clicked it' };
  }

  private async execute(action: Action, pre: { point?: { x: number; y: number }; bundleId?: string }, risk: RiskClass = 'local'): Promise<{ ok: boolean; detail?: string; extra?: string }> {
    const d = this.deps.driver;
    const node = 'id' in action && typeof action.id === 'number' ? this.known.get(action.id) : undefined;
    const needNode = (id: number) => {
      if (!this.known.has(id)) throw new DriverError('stale', `there is no element #${id}; use an id from the latest observation`, 'core');
    };
    switch (action.kind) {
      case 'press': {
        needNode(action.id);
        this.showTarget(node, 'press', true);
        await this.cursorLead();
        return await this.pressVerified(action.id, node, risk);
      }
      case 'set': {
        needNode(action.id);
        this.showTarget(node, 'type', false);
        const r = await d.call('ax.setValue', { id: action.id, fp: node?.fp, value: action.text });
        return { ok: true, detail: r.method === 'paste' ? 'set by pasting' : undefined };
      }
      case 'type':
        await d.call('input.type', { text: action.text, method: 'auto' });
        return { ok: true };
      case 'key': {
        if (action.combo === 'cmd+q' && currentOS() === 'darwin') {
          // Chrome (and apps like it) ignore a tapped ⌘Q and show "Hold ⌘Q to Quit"; the
          // app's Quit menu item always works, so press the item bound to ⌘Q instead.
          // The classifier already judged this as the key cmd+q (Quit). Older drivers lack
          // ax.menuShortcut; then, or if no item has ⌘Q, fall back to the keys.
          try {
            const r = await d.call('ax.menuShortcut', { key: 'q' });
            return { ok: true, detail: r.title ? `chose ${r.title} from the menu` : undefined };
          } catch (error) {
            if (error instanceof DriverError && (error.code === 'floor' || error.code === 'not_permitted')) throw error;
          }
        }
        await d.call('input.keys', { combo: action.combo, repeat: action.repeat });
        return { ok: true };
      }
      case 'menu':
        await d.call('ax.menu', { path: action.path });
        return { ok: true };
      case 'select':
        needNode(action.id);
        this.showTarget(node, 'select', false);
        await d.call('ax.select', { id: action.id, fp: node?.fp, start: action.start, length: action.end - action.start });
        return { ok: true };
      case 'context':
        needNode(action.id);
        this.showTarget(node, 'menu', true);
        await this.cursorLead();
        await d.call('ax.showMenu', { id: action.id, fp: node?.fp });
        return { ok: true };
      case 'click_point':
      case 'click_target': {
        const p = pre.point!;
        if (this.deps.settings().showAgentCursor) this.deps.emit({ type: 'overlay.cursor', x: p.x, y: p.y, label: 'click', click: true });
        await this.cursorLead();
        const button = action.kind === 'click_point' ? action.button : 'left';
        const count = action.kind === 'click_point' ? action.count : 1;
        await d.call('input.click', { ...p, button, count });
        return { ok: true };
      }
      case 'scroll': {
        if (action.id != null) {
          needNode(action.id);
          await d.call('ax.scroll', { id: action.id, direction: action.direction, amount: action.amount });
        } else {
          const frame = this.snapshot?.window?.frame ?? [0, 0, 800, 600];
          const c = this.center(frame);
          // Driver convention: lines; positive dy scrolls down, positive dx scrolls right.
          const dy = action.direction === 'down' ? action.amount : action.direction === 'up' ? -action.amount : 0;
          const dx = action.direction === 'right' ? action.amount : action.direction === 'left' ? -action.amount : 0;
          await d.call('input.scroll', { ...c, dx, dy });
        }
        return { ok: true };
      }
      case 'drag': {
        needNode(action.from);
        needNode(action.to);
        const from = this.center(this.known.get(action.from)!.frame);
        const to = this.center(this.known.get(action.to)!.frame);
        if (this.deps.settings().showAgentCursor) this.deps.emit({ type: 'overlay.cursor', x: to.x, y: to.y, label: 'drag' });
        await d.call('input.drag', { from, to, steps: 24 });
        return { ok: true };
      }
      case 'find': {
        const r = await d.call('ax.find', { query: action.query, maxResults: 8 });
        // A match with no size is a placeholder for something not on screen (System Settings rows
        // scrolled out of a list); it is already dead, and pressing it fails as an unknown element.
        const nodes = r.nodes.filter((n) => n.frame[2] > 0 && n.frame[3] > 0);
        const dropped = r.nodes.length - nodes.length;
        for (const n of nodes) this.remember(n, this.snapshot?.app.pid);
        return {
          ok: true,
          detail: `${nodes.length} match${nodes.length === 1 ? '' : 'es'}${dropped ? ` (${dropped} more not on screen: scroll to find ${dropped === 1 ? 'it' : 'them'})` : ''}`,
          extra: formatFindResults(action.query, nodes),
        };
      }
      case 'open_app': {
        const info = await d.call('apps.open', { bundleId: pre.bundleId!, timeoutMs: 12_000 });
        return { ok: true, detail: `${info.name} is frontmost` };
      }
      case 'open_url':
        await d.call('apps.openURL', { url: action.url, allowedSchemes: this.deps.settings().allowedUrlSchemes });
        return { ok: true };
      case 'script': {
        const r = await d.call('script.run', { id: action.id, params: action.params });
        return { ok: true, detail: r.output ? clipDetail(r.output) : undefined };
      }
      case 'shortcut': {
        const r = await d.call('script.run', { id: 'shortcuts.run', params: { name: action.name } });
        return { ok: true, detail: r.output ? clipDetail(r.output) : undefined };
      }
      case 'wait':
        await sleep(action.ms, this.abort.signal);
        return { ok: true };
      case 'look': {
        const shot = await this.capture();
        if (!shot) return { ok: false, detail: currentOS() === 'win32' ? 'screen capture failed (the window may run as administrator)' : 'screen capture failed (Screen Recording permission?)' };
        this.pendingImage = shot.jpegBase64;
        return { ok: true, detail: `screenshot ${shot.width}×${shot.height} attached` };
      }
      case 'ask':
      case 'done':
      case 'fail':
        return { ok: true };
    }
  }

  /** Classify → (confirm) → execute one action. */
  private async step(action: Action, index: number): Promise<StepResult & { stopTask?: string; changesUi: boolean }> {
    const line = formatAction(action);
    const t0 = performance.now();
    const report = (risk: RiskClass, outcome: StepReport['outcome'], detail?: string) => {
      this.steps += 1;
      const id = 'id' in action && typeof action.id === 'number' ? action.id : null;
      const node = id != null ? this.known.get(id) : undefined;
      const target = node ? (node.label || node.placeholder || node.value || undefined)?.slice(0, 60) : undefined;
      this.deps.emit({ type: 'task.step', taskId: this.taskId, step: { index, action: line, risk, outcome, detail, target, ms: Math.round(performance.now() - t0) } });
      this.deps.audit({ taskId: this.taskId, at: new Date().toISOString(), kind: 'action', action: line, app: this.snapshot?.app.bundleId, risk, outcome, detail });
    };
    let pre: Awaited<ReturnType<TaskSession['preResolve']>>;
    try {
      const ids = actionIds(action);
      const notCurrent = await this.ensureCurrent(ids);
      if (notCurrent) {
        report('local', 'failed', notCurrent);
        return { line, ok: false, detail: notCurrent, changesUi: false };
      }
      if (POINTED_KINDS.has(action.kind)) {
        for (const id of ids) {
          const hidden = await this.bringIntoView(id);
          if (hidden) {
            report('local', 'failed', hidden);
            return { line, ok: false, detail: hidden, changesUi: true };
          }
        }
      }
      pre = await this.preResolve(action);
    } catch (error) {
      const msg = describeError(error);
      report('local', 'failed', msg);
      return { line, ok: false, detail: msg, changesUi: false };
    }
    if (pre.error) {
      report('local', 'failed', pre.error);
      return { line, ok: false, detail: pre.error, changesUi: false };
    }
    if (action.kind === 'press' || action.kind === 'context') {
      const role = this.known.get(action.id)?.role;
      if (role === 'AXWindow' || role === 'AXApplication' || role === 'AXSheet') {
        const msg = `#${action.id} is the whole ${role.replace(/^AX/, '').toLowerCase()}; pressing it clicks its middle. Press the control inside it instead`;
        report('local', 'failed', msg);
        return { line, ok: false, detail: msg, changesUi: false };
      }
    }
    if (action.kind === 'set') {
      const role = this.known.get(action.id)?.role;
      if (role && NOT_EDITABLE.has(role)) {
        const msg = `#${action.id} is a ${role.replace(/^AX/, '').toLowerCase()}, not a text field; press it, or set the field that holds the text`;
        report('local', 'failed', msg);
        return { line, ok: false, detail: msg, changesUi: false };
      }
    }
    let decision = decide(classify(action, this.safetyContext(pre.extra)), this.deps.settings().autonomy);
    // An irreversible action after other actions in the same turn: let the UI
    // settle and re-read the window first, so the classifier and the confirm
    // card judge the state the earlier steps produced, not the one before them.
    if (index > 0 && decision.risk === 'irreversible' && decision.verdict !== 'deny') {
      await this.settle();
      await this.observe();
      try {
        pre = await this.preResolve(action);
      } catch (error) {
        const msg = describeError(error);
        report('local', 'failed', msg);
        return { line, ok: false, detail: msg, changesUi: false };
      }
      if (pre.error) {
        report('local', 'failed', pre.error);
        return { line, ok: false, detail: pre.error, changesUi: false };
      }
      decision = decide(classify(action, this.safetyContext(pre.extra)), this.deps.settings().autonomy);
    }
    if (decision.verdict === 'deny') {
      this.floorHits += 1;
      report('floor', 'denied', decision.reason);
      return { line, ok: false, detail: `refused by Wayward's safety floor: ${decision.reason}`, changesUi: false, stopTask: this.floorHits >= 2 ? decision.reason : undefined };
    }
    if (decision.verdict === 'confirm') {
      const approved = await this.confirm(decision, action);
      this.checkStop();
      if (!approved) {
        report(decision.risk, 'denied', 'you declined');
        return { line, ok: false, detail: 'the user declined', changesUi: false, stopTask: `You declined: ${decision.effect}` };
      }
    }
    this.setPhase('acting', describeAction(action, this.known));
    try {
      // A press tracks this itself: it may re-read the window after acting.
      if (!OBSERVING_KINDS.has(action.kind) && action.kind !== 'press') this.stale = true;
      const r = await this.execute(action, pre, decision.risk);
      report(decision.risk, r.ok ? 'ok' : 'failed', r.detail);
      return { line, ok: r.ok, detail: [r.detail, r.extra].filter(Boolean).join('\n') || undefined, changesUi: !OBSERVING_KINDS.has(action.kind) };
    } catch (error) {
      if (error instanceof StopSignal) throw error;
      const msg = describeError(error);
      report(decision.risk, 'failed', msg);
      if (error instanceof DriverError && error.code === 'not_permitted') {
        // Windows has no grant to give: one app is out of reach (it runs as administrator).
        // Tell the pilot, so it can work elsewhere, and stop if it runs into this again.
        if (currentOS() === 'win32') {
          this.blockedHits += 1;
          return { line, ok: false, detail: msg, changesUi: true, stopTask: this.blockedHits >= 2 ? msg : undefined };
        }
        return { line, ok: false, detail: msg, changesUi: false, stopTask: 'Wayward needs Accessibility and Screen Recording permission for WaywardDriver' };
      }
      return { line, ok: false, detail: msg, changesUi: true };
    }
  }

  // ── Main loop ─────────────────────────────────────────────────────────────

  async run(): Promise<TaskOutcome> {
    const { driver, emit } = this.deps;
    this.started = performance.now();
    let turns = 0;
    let promptTokens = 0;
    let evaluatedTokens = 0;
    let fastPath: string | null = null;
    emit({ type: 'task.request', taskId: this.taskId, text: this.request });
    this.deps.audit({ taskId: this.taskId, at: new Date().toISOString(), kind: 'request', request: this.request });
    const offActivity = driver.on('userActivity', (e) => {
      // A screen reader user moves through the screen with keys: that is not taking over.
      if (e?.kind === 'key' && this.deps.screenReader?.()) return;
      if (this.confirming || Date.now() < this.ignoreActivityUntil) return;
      // While the model thinks too: its plan would otherwise run under the user's hands.
      if (this.phase === 'acting' || this.phase === 'thinking') this.pause('You took over: press the hotkey to resume');
    });
    const finish = (ok: boolean, summary: string): TaskOutcome => {
      const outcome: TaskOutcome = { taskId: this.taskId, ok, summary, steps: this.steps, elapsedMs: Math.round(performance.now() - this.started), turns, promptTokens, evaluatedTokens, fastPath };
      if (this.overheard && ok && this.steps === 0 && summary.trim().replace(/[.!]+$/, '').toLowerCase() === NOT_FOR_ME) outcome.notForMe = true;
      this.setPhase(ok ? 'done' : this.abort.signal.aborted ? 'stopped' : 'failed', summary);
      emit({ type: 'task.done', taskId: this.taskId, summary, ok, steps: this.steps, elapsedMs: outcome.elapsedMs });
      this.deps.audit({ taskId: this.taskId, at: new Date().toISOString(), kind: 'outcome', outcome: ok ? 'done' : 'failed', detail: summary });
      return outcome;
    };

    try {
      await driver.call('task.begin', { taskId: this.taskId });
    } catch (error) {
      offActivity();
      return finish(false, `WaywardDriver is not available: ${describeError(error)}`);
    }
    try {
      // 1. Fast path: no LLM.
      const fast = matchFastPath(this.request);
      if (fast) {
        this.setPhase('acting', fast.summary);
        const results = [];
        for (const [i, action] of fast.actions.entries()) {
          await this.waitIfPaused();
          const r = await this.step(action, i);
          results.push(r);
          if (r.stopTask) return finish(false, r.stopTask);
          if (!r.ok || this.steers.length) break;
        }
        // The user said more while it ran ("open Safari" … "and go to YouTube"): the pilot takes it from here.
        const steered = this.steers.length > 0 && !!this.deps.pilot;
        if (results.length === fast.actions.length && results.every((r) => r.ok) && !steered) {
          fastPath = fast.name;
          return finish(true, fast.summary);
        }
        this.deps.log('info', steered ? `fast path ${fast.name} steered; handing to the pilot` : `fast path ${fast.name} failed; handing to the pilot`);
      }

      // 2. Pilot loop.
      const pilot = this.deps.pilot;
      if (!pilot) return finish(false, 'No model is ready yet. Open Wayward settings to prepare the models.');
      this.setPhase('thinking', 'Looking at the screen');
      const first = await this.firstTurn(pilot);
      let snap = first.snapshot;
      const { messages, grammar } = first;
      let failures = 0;
      let formatErrors = 0;
      let noChange = 0;
      let stuckTurns = 0;
      let escalated = false;
      const seen = new Map<string, number>();

      while (turns < MAX_TURNS) {
        await this.waitIfPaused();
        turns += 1;
        // Think harder once per stuck episode, not on every turn after it.
        const escalate = !escalated && (failures >= 2 || noChange >= 2);
        if (escalate) escalated = true;
        this.setPhase('thinking', escalate ? 'Thinking harder' : undefined);
        let noteSent = false;
        // Steering arrived since the last message: add it before asking the model.
        const pending = this.takeSteers();
        if (pending) appendToLast(messages, pending);
        const pausesBefore = this.pauses;
        const turnAbort = new AbortController();
        this.turnAbort = turnAbort;
        const onTaskAbort = () => turnAbort.abort();
        this.abort.signal.addEventListener('abort', onTaskAbort, { once: true });
        let reply: Awaited<ReturnType<typeof pilot.complete>>;
        try {
          reply = await pilot.complete({
          messages,
          grammar: escalate ? undefined : grammar,
          thinking: escalate,
          maxTokens: escalate ? 3000 : 220,
          signal: turnAbort.signal,
          session: this.chatSession,
          onText: (_d, soFar) => {
            if (noteSent) return;
            const m = /^>\s*(.+)\n/.exec(soFar);
            if (m) {
              noteSent = true;
              this.setPhase('thinking', m[1].trim());
            }
          },
        });
        } catch (error) {
          // Dropped for steering: ask again with the user's words added.
          if (!this.abort.signal.aborted && this.steers.length) {
            turns -= 1;
            continue;
          }
          throw error;
        } finally {
          this.turnAbort = null;
          this.abort.signal.removeEventListener('abort', onTaskAbort);
        }
        // The user spoke as the reply finished: it was planned without their words, so ask again.
        if (turnAbort.signal.aborted && this.steers.length && !this.abort.signal.aborted) {
          turns -= 1;
          continue;
        }
        promptTokens += reply.timings.promptTokens;
        evaluatedTokens += reply.timings.promptEvaluated;
        // Replies can hold typed text (email bodies): only logged when debugging.
        if (process.env.WAYWARD_DEBUG) this.deps.log('debug', `turn ${turns} reply: ${JSON.stringify(reply.text)}`);
        this.deps.log('debug', `turn ${turns}: prompt ${reply.timings.promptTokens} (eval ${reply.timings.promptEvaluated}) in ${Math.round(reply.timings.promptMs)} ms, gen ${reply.timings.predictedTokens} in ${Math.round(reply.timings.predictedMs)} ms`);
        this.checkStop();

        let turn: Turn;
        try {
          turn = parseTurn(reply.text);
        } catch (error) {
          formatErrors += 1;
          if (!reply.text.trim() && reply.reasoning) this.deps.log('warn', `turn ${turns}: the model only reasoned (${reply.reasoning.length} chars, finish ${reply.finishReason}) and wrote no action`);
          messages.push({ role: 'assistant', content: reply.text.trim() || '(empty)' });
          messages.push({ role: 'user', content: `Format error: ${(error as Error).message}. Reply in plain text: a line "> note", then one action per line, written like press #12 or type "hello" (no JSON, no tool calls).` });
          if (formatErrors >= 3) return finish(false, 'The model kept producing invalid actions.');
          continue;
        }
        messages.push({ role: 'assistant', content: reply.text.trim() });
        // Three bad replies in a row end the task; one now and then between good turns doesn't
        // (a long task used to fail after the work was done).
        formatErrors = 0;

        const first = turn.actions[0];
        // The user spoke before it could finish: they may want more, so the model hears them first.
        if ((first.kind === 'done' || first.kind === 'fail') && this.steers.length) {
          messages.push({ role: 'user', content: this.takeSteers()! });
          continue;
        }
        if (first.kind === 'done') return finish(true, first.summary);
        if (first.kind === 'fail') return finish(false, first.reason);
        if (first.kind === 'ask') {
          this.setPhase('paused', first.question);
          emit({ type: 'task.ask', taskId: this.taskId, question: first.question });
          const answer = await new Promise<string | null>((resolve) => {
            const timer = setTimeout(() => resolve(null), ASK_TIMEOUT_MS);
            this.answerWaiter = (text) => {
              clearTimeout(timer);
              resolve(text);
            };
            this.abort.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve('');
            }, { once: true });
          });
          this.answerWaiter = null;
          this.checkStop();
          if (answer === null) return finish(false, `No answer to "${first.question}", so Wayward stopped.`);
          snap = await this.observe();
          messages.push({ role: 'user', content: `The user answered: ${answer}\n${this.diffText(null, snap).text}` });
          continue;
        }

        if (turn.note) this.setPhase('acting', turn.note);
        const results: StepResult[] = [];
        const extras: string[] = [];
        let uiChanged = false;
        for (const [i, action] of turn.actions.entries()) {
          await this.waitIfPaused();
          // The user took over since this turn was planned: the screen may not be what the plan expects.
          if (this.pauses !== pausesBefore) {
            results.push({ line: i === 0 ? '(this turn)' : '(the rest of this turn)', ok: false, detail: 'skipped: the user took over the computer, so the screen may have changed' });
            break;
          }
          const r = await this.step(action, i);
          results.push({ line: r.line, ok: r.ok, detail: r.detail });
          uiChanged ||= r.changesUi;
          if (r.stopTask) return finish(false, r.stopTask);
          if (!r.ok) break;
          if (this.steers.length && i < turn.actions.length - 1) {
            results.push({ line: '(the rest of this turn)', ok: false, detail: 'skipped: the user spoke' });
            break;
          }
          // Let the UI catch up between dependent actions that change it.
          if (r.changesUi && this.stale && i < turn.actions.length - 1) await this.settle();
        }
        // A verified press may have settled and read the window already.
        const reuse = uiChanged && !this.stale && this.snapshot !== null;
        if (uiChanged && !reuse) await this.settle();
        const prev = snap;
        snap = reuse ? this.snapshot! : await this.observe();
        const diff = this.diffText(prev, snap);
        // Skipped because the user spoke or took over is not the model failing.
        const anyFailed = results.some((r) => !r.ok && !r.detail?.startsWith('skipped:'));
        failures = anyFailed ? failures + 1 : 0;
        noChange = uiChanged && diff.changed === 0 && !diff.full ? noChange + 1 : 0;
        const progressed = !anyFailed && (diff.changed > 0 || diff.full);
        stuckTurns = progressed ? 0 : stuckTurns + 1;
        if (progressed) escalated = false;
        let repeated = 0;
        for (const r of results) {
          const n = (seen.get(r.line) ?? 0) + 1;
          seen.set(r.line, n);
          if (n >= 3 && !/^(find|wait|look|key (tab|down|up|return))/.test(r.line)) repeated = Math.max(repeated, n);
        }
        // Say where typed text landed: typing goes to the keyboard focus, which small
        // models lose track of (e.g. an email body typed into the To field).
        for (const a of turn.actions) {
          if (a.kind !== 'type' || a.text.trim().length < 3) continue;
          const needle = a.text.replace(/\n/g, ' ').trim().slice(0, 40);
          const hit = snap.nodes.find((n) => typeof n.value === 'string' && n.value.replace(/\n/g, ' ').includes(needle));
          if (hit) extras.push(`Your typed text is now in #${hit.id} ${hit.role.replace(/^AX/, '').toLowerCase()} "${hit.label ?? ''}"${hit.value === a.text ? '' : ` (it now reads ${JSON.stringify(String(hit.value).slice(0, 80))})`}.`);
        }
        if (turn.dropped?.length) extras.push(`Not run: at most ${MAX_ACTIONS_PER_TURN} actions run per turn, so these did not happen: ${turn.dropped.join(' | ')}`);
        const steer = this.takeSteers();
        if (steer) extras.unshift(steer);
        if (noChange >= 2) extras.push('Your last actions changed nothing visible. Try a different approach.');
        if (repeated) extras.push(`You have now run the same action ${repeated} times. It is not working; do something different, or ask or fail.`);
        if (stuckTurns >= 6) extras.push('Six turns without progress. Reply with ask or fail now.');
        if (stuckTurns >= 9) return finish(false, 'Wayward got stuck and stopped instead of guessing.');
        const text = resultsMessage(results, diff.text, extras);
        if (this.screenEveryTurn(pilot)) {
          // A look this turn already captured the screen as it is now.
          const image = this.pendingImage ?? (await this.capture())?.jpegBase64 ?? null;
          // Only the newest screenshot stays: older ones cost prompt tokens and describe a screen that is gone.
          if (image) dropImages(messages);
          messages.push({ role: 'user', content: withImage(text, image) });
        } else {
          messages.push({ role: 'user', content: withImage(text, this.pendingImage) });
        }
        this.pendingImage = null;
      }
      return finish(false, `Stopped after ${MAX_TURNS} turns without finishing.`);
    } catch (error) {
      if (error instanceof StopSignal || this.abort.signal.aborted) return finish(false, 'Stopped.');
      this.deps.log('error', `task failed: ${(error as Error).stack ?? error}`);
      return finish(false, describeError(error));
    } finally {
      offActivity();
      this.deps.emit({ type: 'overlay.clear' });
      await driver.call('task.end', { taskId: this.taskId }).catch(() => undefined);
    }
  }
}

const SCREEN_EVERY_TURN_NOTE = 'A screenshot of the front window comes with this message and with every result. Use it with the tree: ids for elements in the tree, click x,y for things only the screenshot shows.';

/** Replace the screenshots in earlier messages with a short note. */
function dropImages(messages: ChatMessage[]): void {
  for (const m of messages) {
    if (typeof m.content === 'string' || !m.content.some((p) => p.type === 'image_url')) continue;
    m.content = m.content.map((p) => (p.type === 'image_url' ? { type: 'text' as const, text: '(earlier screenshot removed)' } : p));
  }
}

/** Add a line to the last (user) message, which may carry an image. */
function appendToLast(messages: ChatMessage[], line: string): void {
  const last = messages[messages.length - 1];
  if (!last) return;
  if (typeof last.content === 'string') last.content = `${last.content}\n${line}`;
  else last.content = [...last.content, { type: 'text', text: line }];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}

function clipDetail(text: string): string {
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function describeError(error: unknown): string {
  if (error instanceof DriverError) {
    switch (error.code) {
      case 'stale':
        return `${error.message} (the element changed; use the latest ids)`;
      case 'not_permitted':
        return currentOS() === 'win32' ? error.message : `macOS permission missing: ${error.message}`;
      case 'secure_input':
        return 'a password field or secure input is active; Wayward will not type there';
      case 'floor':
        return `refused by WaywardDriver: ${error.message}`;
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/** Plain-words description for the HUD. */
export function describeAction(action: Action, known: Map<number, AXNode>): string {
  const label = (id: number) => {
    const n = known.get(id);
    return n?.label ? `"${n.label}"` : `#${id}`;
  };
  switch (action.kind) {
    case 'press':
      return `Pressing ${label(action.id)}`;
    case 'set':
      return `Filling ${label(action.id)}`;
    case 'type':
      return 'Typing';
    case 'key':
      return `Pressing ${action.combo}`;
    case 'menu':
      return `Choosing ${action.path.join(' › ')}`;
    case 'select':
      return 'Selecting text';
    case 'context':
      return `Opening the menu for ${label(action.id)}`;
    case 'click_point':
    case 'click_target':
      return action.kind === 'click_target' ? `Clicking ${action.description}` : 'Clicking';
    case 'scroll':
      return `Scrolling ${action.direction}`;
    case 'drag':
      return `Dragging ${label(action.from)}`;
    case 'find':
      return `Looking for "${action.query}"`;
    case 'open_app':
      return `Opening ${action.app}`;
    case 'open_url':
      return `Opening ${action.url.replace(/^https?:\/\//, '').slice(0, 40)}`;
    case 'script':
      return `Running ${action.id}`;
    case 'shortcut':
      return `Running Shortcut "${action.name}"`;
    case 'wait':
      return 'Waiting';
    case 'look':
      return 'Looking at the screen';
    case 'ask':
      return action.question;
    case 'done':
      return action.summary;
    case 'fail':
      return action.reason;
  }
}

/** Element ids an action acts on. */
function actionIds(action: Action): number[] {
  if (action.kind === 'drag') return [action.from, action.to];
  if (action.kind === 'scroll') return action.id != null ? [action.id] : [];
  if ('id' in action && typeof action.id === 'number' && action.kind !== 'script') return [action.id];
  return [];
}
