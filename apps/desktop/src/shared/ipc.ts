// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Wayward.app's own IPC between the main process and its renderers.
 *
 * Three channels, all set up by the single preload:
 *   wayward:push    main → renderer   Push
 *   wayward:send    renderer → main   UiCommand (fire and forget)
 *   wayward:invoke  renderer → main   UiRequest → response
 *
 * Main checks every UiCommand's shape and which window sent it.
 */

import type {
  CalibrationResult,
  ConfirmRequest,
  CoreStatus,
  Rect,
  RiskClass,
  Settings,
  StepReport,
  TierId,
} from '@wayward/protocol';

import { m, type UiLanguage } from './i18n.ts';
import type { PracticeView } from './practice.ts';
import { isWindows } from './platform.ts';

export const CH_PUSH = 'wayward:push';
export const CH_SEND = 'wayward:send';
export const CH_INVOKE = 'wayward:invoke';
/** Sync, at preload time: the app's language and its catalog (UiLanguage). */
export const CH_LANGUAGE = 'wayward:language';

export type WindowRole = 'hud' | 'overlay' | 'confirm' | 'onboarding' | 'settings' | 'mic' | 'sandbox';

// ── HUD ─────────────────────────────────────────────────────────────────────

export type HudMode =
  | 'hidden'
  | 'entry'
  | 'listening'
  | 'transcribing'
  | 'thinking'
  | 'acting'
  | 'confirming'
  | 'paused'
  | 'asking'
  | 'done'
  | 'error'
  /** A quiet note that a Wayward update is downloading or ready to install. */
  | 'update';

export interface HudStep {
  index: number;
  text: string;
  outcome: StepReport['outcome'];
  risk: RiskClass;
  ms: number;
  detail?: string;
}

export interface HudHotkeys {
  ptt: string;
  /** The wake word while always-listening is on (spoken approval: "Wayward, send it"). */
  wake?: string;
  stop: string;
  approve: string;
  entry: string;
}

export interface HudView {
  mode: HudMode;
  /** What the user asked: final transcript or typed text. */
  request: string;
  /** Live transcript while listening. */
  partial: string;
  /** Main line: the current action in plain words, the question, the summary. */
  headline: string;
  /** Secondary line. */
  detail: string;
  steps: HudStep[];
  ok: boolean;
  /** "7 steps · 4.2 s" */
  meta: string;
  /** Listening until the next press of the talk hotkey (always true: talk is a toggle). */
  toggled: boolean;
  /** The mic is always on and Wayward answers to its wake word; a pause sends. */
  ambient: boolean;
  /** Listening between commands of a conversation: no name needed, "stop listening" ends it. */
  conversation?: boolean;
  /** Wayward hears the user right now without the name (conversation, a question, a card, mid-command): show the waveform on any pill. */
  hearing?: boolean;
  /** The user is talking over the running task (to steer it): their words so far; null when not. */
  steering?: string | null;
  /** The name Wayward answers to ("Wayward"), for copy like "Say “Wayward, …”". */
  wakeWord: string;
  hotkeys: HudHotkeys;
  /** For 'error': an action button. */
  action?: { id: 'restart-core' | 'open-settings' | 'open-permissions' | 'open-mic-settings' | 'open-onboarding' | 'update-check'; label: string };
  /** For 'update': the new version and what changed. */
  update?: HudUpdate;
  /** Auto-hide deadline (epoch ms), for the done countdown hairline. */
  hideAt?: number;
  /** Bumps on every new task so the renderer can reset transitions. */
  taskKey: string;
}

export interface HudUpdate {
  version: string;
  /** downloading: just a note; ready: offers Restart and Later. */
  phase: 'downloading' | 'ready';
  /** A one- or two-line excerpt of the release notes, or ''. */
  notes: string;
}

// ── Overlay ─────────────────────────────────────────────────────────────────

export type OverlayMsg =
  | { kind: 'origin'; x: number; y: number; width: number; height: number; reducedMotion: boolean }
  | { kind: 'cursor'; x: number; y: number; label?: string; click?: boolean }
  | { kind: 'highlight'; id: number; rect: Rect; label?: string; ttlMs: number }
  | { kind: 'clear' }
  | { kind: 'hide-cursor' };

// ── App state shared with settings and onboarding ───────────────────────────

export interface AppPrefs {
  /** Text entry shortcut, handled by Electron globalShortcut. */
  entryHotkey: string;
  /** Check GitHub for new Wayward releases at launch and every few hours. */
  autoUpdate: boolean;
}

// ── Updates ─────────────────────────────────────────────────────────────────

export type UpdateState = 'unsupported' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error';

/**
 * Why this copy of Wayward can't update itself: a development run, a build
 * not signed with Wayward's Developer ID (Squirrel.Mac would refuse the new
 * one), an app run from the DMG or a translocated folder (on Windows: a copy
 * the installer didn't put in place, such as the portable zip), or neither macOS nor Windows.
 */
export type UpdateUnsupportedReason = 'dev' | 'unsigned' | 'not-installed' | 'platform';

export interface UpdateStatus {
  state: UpdateState;
  unsupported: UpdateUnsupportedReason | null;
  currentVersion: string;
  /** The user's "Check for updates automatically" setting. */
  automatic: boolean;
  /** The version found, downloading or ready to install. */
  version: string | null;
  /** Release notes as plain text. */
  notes: string | null;
  /** The release's page on GitHub. */
  releaseUrl: string | null;
  /** Download progress, 0–100, while downloading. */
  percent: number | null;
  lastCheckedAt: number | null;
  nextCheckAt: number | null;
  /** Why the last check or download failed, in plain words. */
  error: string | null;
  /** The user chose Restart to Update while Wayward was busy: install once it's idle. */
  installQueued: boolean;
}

export type CoreLinkState = 'starting' | 'up' | 'restarting' | 'failed' | 'missing' | 'mock';

export interface ModelProgress {
  role: string;
  phase: 'loading' | 'ready' | 'unloaded' | 'error';
  detail?: string;
  at: number;
}

export interface AppState {
  version: string;
  mock: boolean;
  core: { state: CoreLinkState; detail?: string; attempt: number; nextRetryAt?: number };
  status: CoreStatus | null;
  settings: Settings;
  prefs: AppPrefs;
  microphone: 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown';
  openAtLogin: boolean;
  modelProgress: Record<string, ModelProgress>;
  calibration: CalibrationResult | null;
  /** Tier from RAM before core reports one. */
  detectedTier: TierId;
  memGB: number;
  chip: string;
  /** Hotkeys that Electron failed to register (conflicts). */
  hotkeyErrors: string[];
  logPath: string;
  update: UpdateStatus;
  /** Names of the API keys stored for endpoints (never the keys). */
  storedKeys: string[];
  /** A screen reader is running (VoiceOver, Narrator, NVDA…), as Electron detects it. */
  screenReader: boolean;
}

export interface RunningApp {
  bundleId: string;
  name: string;
  icon?: string;
}

// ── Messages ────────────────────────────────────────────────────────────────

export type Push =
  | { kind: 'hud'; view: HudView }
  | { kind: 'level'; level: number }
  | { kind: 'overlay'; msg: OverlayMsg }
  | { kind: 'confirm'; confirm: ConfirmRequest; hotkeys: HudHotkeys }
  | { kind: 'confirm-closed'; confirmId: string; approved: boolean; reason: string }
  | { kind: 'state'; state: AppState }
  | { kind: 'mic'; command: 'start' | 'stop' | 'release' }
  | { kind: 'sandbox-result'; ok: boolean }
  /** Onboarding's practice step: what Wayward hears and whether the practice task runs. */
  | { kind: 'practice'; view: PracticeView }
  | { kind: 'onboarding-step'; step: number }
  | { kind: 'settings-section'; section: string }
  | { kind: 'snapshot'; on: boolean }
  /** The app's language changed (Settings › Voice › Language). */
  | { kind: 'language'; language: UiLanguage };

export type PrivacyPane = 'accessibility' | 'screenRecording' | 'microphone' | 'inputMonitoring' | 'automation';

export type UiCommand =
  | { type: 'hud.submit'; text: string }
  | { type: 'hud.answer'; text: string }
  | { type: 'hud.close' }
  | { type: 'hud.resize'; height: number }
  /** What the HUD's live region just said, for the screen reader (its window never has focus). */
  | { type: 'hud.announce'; text: string; assertive: boolean }
  | { type: 'hud.action'; id: string }
  /** Pointer over the HUD; `control` when it is over a button or field (the HUD then takes clicks). */
  | { type: 'hud.hover'; on: boolean; control?: boolean }
  | { type: 'hud.stop' }
  | { type: 'confirm.reply'; confirmId: string; approve: boolean }
  | { type: 'confirm.resize'; height: number }
  /** The pointer is on the confirm card: hold its countdown (on) or let it run again. */
  | { type: 'confirm.hold'; confirmId: string; on: boolean }
  | { type: 'settings.set'; patch: Partial<Settings> }
  | { type: 'prefs.set'; patch: Partial<AppPrefs> }
  | { type: 'login.set'; on: boolean }
  | { type: 'models.prepare' }
  | { type: 'permissions.request'; kind: 'accessibility' | 'screenRecording' | 'inputMonitoring' }
  | { type: 'permissions.reset'; kind: 'accessibility' | 'screenRecording' }
  | { type: 'driver.install' }
  | { type: 'calibrate' }
  | { type: 'status.refresh' }
  | { type: 'mic.request' }
  | { type: 'open.privacy'; pane: PrivacyPane }
  | { type: 'open.logs' }
  | { type: 'diagnostics.copy' }
  | { type: 'core.restart' }
  /** Onboarding's practice step: on/off screen, talk (like the talk shortcut), or type it instead. */
  | { type: 'practice'; action: 'begin' | 'end' | 'talk' | 'type' }
  | { type: 'sandbox.result'; ok: boolean }
  | { type: 'onboarding.finish' }
  | { type: 'onboarding.open' }
  | { type: 'settings.open' }
  | { type: 'update.check' }
  | { type: 'update.install' }
  | { type: 'update.notes' }
  /** Store an endpoint API key under a name, or remove it (null). Settings only. */
  | { type: 'endpoint.key'; ref: string; key: string | null }
  /** Open a provider's page for creating an API key. */
  | { type: 'open.keyPage'; provider: string }
  | { type: 'window.close' }
  | { type: 'mic.frame'; pcm: Int16Array; level: number }
  | { type: 'mic.state'; state: 'capturing' | 'stopped' | 'released' | 'error'; error?: string; errorName?: string }
  /** What audio processing the microphone got (for the log). */
  | { type: 'mic.info'; text: string };

export type ModelList = { ok: true; models: string[] } | { ok: false; error: string };

export type UiRequest =
  | { type: 'state.get' }
  | { type: 'apps.running' }
  | { type: 'role.get' }
  /** The models an endpoint offers, with a key typed but not saved yet, or the stored key of that name. */
  | { type: 'endpoint.models'; url: string; keyRef?: string; key?: string };

export type UiResponse<R extends UiRequest> = R extends { type: 'state.get' }
  ? AppState
  : R extends { type: 'apps.running' }
    ? RunningApp[]
    : R extends { type: 'role.get' }
      ? WindowRole
      : R extends { type: 'endpoint.models' }
        ? ModelList
        : never;

/** What the preload exposes as `window.wayward`. */
export interface WaywardBridge {
  send(cmd: UiCommand): void;
  invoke<R extends UiRequest>(req: R): Promise<UiResponse<R>>;
  on(listener: (push: Push) => void): () => void;
  platform: string;
  /** The app's language when the window opened; later changes come as a 'language' push. */
  language: UiLanguage;
}

// ── Tier facts (PLAN §3) ────────────────────────────────────────────────────

export interface TierFacts {
  id: TierId;
  name: string;
  ram: string;
  budget: string;
  pilot: string;
  grounder: string;
  context: string;
  download: string;
  targets: string;
}

export const TIER_ORDER: TierId[] = ['compact', 'standard', 'pro', 'max'];
/** Profiles this machine can run: the detected one and every one below it. */
export const tiersUpTo = (best: TierId): TierId[] => TIER_ORDER.slice(0, TIER_ORDER.indexOf(best) + 1);

const MAC_TIERS: Record<TierId, TierFacts> = {
  compact: {
    id: 'compact',
    name: 'Compact',
    ram: m('16–24 GB'),
    budget: m('≈ 10 GB (16–18 GB) · ≈ 19 GB (24 GB)'),
    pilot: m('Qwen4 35B-A3B at Q3 on 24 GB; Qwen3.5 9B on 16–18 GB'),
    grounder: m('The pilot'),
    context: '16k',
    download: m('≈ 6.5–29 GB'),
    targets: m('about 2 s per step'),
  },
  standard: {
    id: 'standard',
    name: 'Standard',
    ram: m('32–48 GB'),
    budget: m('≈ 25–26 GB'),
    pilot: m('Qwen4 35B-A3B at Q4'),
    grounder: m('Dedicated 4B grounder, on demand'),
    context: '32k',
    download: m('≈ 36 GB'),
    targets: m('about 1.5 s per step'),
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    ram: m('64 GB'),
    budget: m('≈ 26 GB'),
    pilot: m('Qwen4 35B-A3B at Q4'),
    grounder: m('The pilot, or an 8B grounder'),
    context: '64k',
    download: m('≈ 36 GB'),
    targets: m('about 1 s per step'),
  },
  max: {
    id: 'max',
    name: 'Max',
    ram: m('96 GB and up'),
    budget: m('≈ 32 GB'),
    pilot: m('Qwen4 35B-A3B at Q6'),
    grounder: m('8–9B grounder at Q8'),
    context: '128k',
    download: m('≈ 53 GB'),
    targets: m('under 1 s per step'),
  },
};

/**
 * Windows: the profile follows the graphics card and RAM together. Qwen4 keeps its
 * shared weights on the GPU and as many expert layers as fit; the rest run from RAM.
 */
const WIN_TIERS: Record<TierId, TierFacts> = {
  compact: {
    ...MAC_TIERS.compact,
    ram: m('8 GB graphics, 16 GB RAM'),
    pilot: m('Qwen3.5-9B vision model, fully on the graphics card'),
  },
  standard: {
    ...MAC_TIERS.standard,
    ram: m('6 GB graphics, 24 GB RAM'),
    budget: m('graphics memory, then RAM'),
    pilot: m('Qwen4 35B-A3B, on the graphics card or split with RAM'),
    grounder: m('The pilot'),
    download: m('≈ 30–37 GB'),
    targets: m('about 2 s per step'),
  },
  pro: {
    ...MAC_TIERS.pro,
    ram: m('16 GB graphics, 32 GB RAM'),
    budget: m('graphics memory, then RAM'),
    pilot: m('Qwen4 35B-A3B mixture-of-experts'),
    grounder: m('The pilot'),
    download: m('≈ 30–37 GB'),
  },
  max: {
    ...MAC_TIERS.max,
    ram: m('32 GB graphics, 64 GB RAM'),
    budget: m('graphics memory'),
    pilot: m('Qwen4 35B-A3B, fully on the graphics card'),
    grounder: m('The pilot'),
    download: m('≈ 37 GB'),
  },
};

export const TIERS: Record<TierId, TierFacts> = isWindows() ? WIN_TIERS : MAC_TIERS;

export function tierFromMemory(memBytes: number): TierId {
  const gb = memBytes / 1024 ** 3;
  if (gb >= 90) return 'max';
  if (gb >= 60) return 'pro';
  if (gb >= 28) return 'standard';
  return 'compact';
}
