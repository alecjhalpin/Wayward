// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * wayward-core ⇄ Wayward.app messages.
 *
 * wayward-core runs as an Electron utility process. Wayward.app's main process
 * talks to it over `process.parentPort` (structured clone). The same messages
 * flow over the CLI's in-process API, so the desktop app and `wayward run`
 * see one surface.
 */

import type { AppInfo, Permissions, Rect } from './driver.ts';

export type RiskClass = 'local' | 'notable' | 'irreversible' | 'floor';
export type AutonomyLevel = 'ask' | 'auto' | 'full';
export type SpeedMode = 'deliberate' | 'balanced' | 'fast';
export type TierId = 'compact' | 'standard' | 'pro' | 'max';

export type TaskPhase =
  | 'idle'
  | 'listening'
  | 'transcribing'
  | 'thinking'
  | 'acting'
  | 'confirming'
  | 'paused'
  | 'done'
  | 'failed'
  | 'stopped';

/** Messages from Wayward.app (main process) to core. */
export type CoreCommand =
  | { type: 'init'; dataDir: string; resourcesDir: string; bridgePath: string | null; appVersion: string }
  | { type: 'task.start'; text: string; source: 'voice' | 'text' | 'mcp' | 'cli' }
  | { type: 'task.stop' }
  | { type: 'task.pause' }
  | { type: 'task.resume' }
  /** The user's answer to an `ask` action. */
  | { type: 'task.answer'; text: string }
  | { type: 'confirm.reply'; confirmId: string; approve: boolean }
  /**
   * The pointer is over the confirm card: hold its countdown so there is time
   * to read it (on), or let it run again with the time that was left (off).
   * Holding never approves; a card held for two minutes is declined.
   */
  | { type: 'confirm.hold'; confirmId: string; on: boolean }
  /**
   * Voice. PCM is 16 kHz mono Int16. `voice.begin` opens the stream: ambient
   * (always listening for the wake word) or a one-command hotkey session.
   * `voice.press` is the talk hotkey: address Wayward, or send if addressed.
   * `voice.end` means the mic stopped; `voice.cancel` drops the command
   * being spoken.
   */
  | { type: 'voice.begin'; ambient?: boolean }
  | { type: 'voice.audio'; pcm: Int16Array }
  | { type: 'voice.press' }
  | { type: 'voice.end' }
  | { type: 'voice.cancel' }
  /**
   * Onboarding practice: while on, a spoken command (with no task or card
   * waiting for one) is reported as `voice.final` but not run; Wayward.app
   * decides what to run with `task.start`.
   */
  | { type: 'voice.hold'; on: boolean }
  /**
   * A screen reader is running (VoiceOver, Narrator, NVDA…), as Electron
   * detects it. While on, its speech must never answer for the user: a confirm
   * card or a question takes a spoken reply only through the talk hotkey, no
   * card counts down, key presses don't pause a task (they are the screen
   * reader's own navigation), and status lines go to the screen reader.
   */
  | { type: 'a11y.screenReader'; on: boolean }
  /**
   * For a screen reader user: post `text` as an accessibility announcement,
   * or with `speak`, say it in Wayward's own voice (macOS ignores announcements
   * from an app that isn't in front, and Wayward's windows never are).
   */
  | { type: 'a11y.announce'; text: string; assertive?: boolean; speak?: boolean }
  | { type: 'settings.get' }
  | { type: 'settings.set'; patch: Partial<Settings> }
  | { type: 'status.get' }
  | { type: 'models.prepare' }
  | { type: 'permissions.request'; kind: 'accessibility' | 'screenRecording' | 'inputMonitoring' | 'microphone' }
  | { type: 'permissions.reset'; kind: 'accessibility' | 'screenRecording' }
  | { type: 'driver.install' }
  | { type: 'calibrate' }
  /**
   * API keys for endpoints, by key name (`endpoint.apiKeyRef`). Wayward.app keeps them
   * encrypted on disk and sends them after each init; core holds them in memory only.
   * Replaces the whole set.
   */
  | { type: 'secrets.set'; secrets: Record<string, string> }
  | { type: 'shutdown' };

/** Messages from core to Wayward.app. */
export type CoreEvent =
  | { type: 'ready'; status: CoreStatus }
  | { type: 'status'; status: CoreStatus }
  | { type: 'settings'; settings: Settings }
  | { type: 'task.phase'; taskId: string; phase: TaskPhase; detail?: string }
  | { type: 'task.request'; taskId: string; text: string }
  /** Listening state: 'addressed' while a command is being spoken (via the name, the hotkey, or answering a question). */
  /** conversation: after a command, the next thing said needs no name, until "stop listening" or a quiet minute. */
  | { type: 'voice.state'; state: 'off' | 'ambient' | 'conversation' | 'addressed'; via?: 'wake' | 'hotkey' | 'answer' | 'conversation' }
  /** The command so far (only while addressed). */
  | { type: 'voice.partial'; text: string }
  | { type: 'voice.final'; text: string }
  | { type: 'voice.level'; rms: number }
  | { type: 'task.step'; taskId: string; step: StepReport }
  | { type: 'task.ask'; taskId: string; question: string }
  | { type: 'task.done'; taskId: string; summary: string; ok: boolean; steps: number; elapsedMs: number }
  | { type: 'confirm.request'; confirm: ConfirmRequest }
  | { type: 'confirm.closed'; confirmId: string; approved: boolean; reason: 'user' | 'countdown' | 'stopped' | 'timeout' }
  /** Where the agent cursor should glide to and what to highlight. Global points. */
  | { type: 'overlay.cursor'; x: number; y: number; label?: string; click?: boolean }
  | { type: 'overlay.highlight'; rect: Rect; label?: string; ttlMs?: number }
  | { type: 'overlay.clear' }
  | { type: 'hotkey'; id: string; phase: 'down' | 'up' }
  | { type: 'speak'; text: string }
  | { type: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; message: string }
  | { type: 'model.progress'; role: string; phase: 'loading' | 'ready' | 'unloaded' | 'error'; detail?: string }
  | { type: 'calibration'; result: CalibrationResult };

export interface StepReport {
  index: number;
  /** The DSL line the pilot emitted. */
  action: string;
  risk: RiskClass;
  outcome: 'ok' | 'denied' | 'failed' | 'skipped' | 'fastpath';
  detail?: string;
  /** What the action acted on, by name ("Send", "Subject:"), for the HUD. */
  target?: string;
  ms: number;
}

export interface ConfirmRequest {
  confirmId: string;
  taskId: string;
  risk: RiskClass;
  /** Short imperative: "Send email to Dana Ruiz". */
  title: string;
  /** Key values shown on the card: recipient, count, amount, destination. */
  facts: { label: string; value: string }[];
  /** What the user asked for, verbatim. */
  request: string;
  /** The verb the user may say after pressing the talk hotkey to approve ("send", "delete"). */
  verb: string;
  /** Seconds before auto-proceed; only for 'notable'. null = explicit approval required. */
  countdownSec: number | null;
  app?: AppInfo;
}

export interface CoreStatus {
  driver: 'missing' | 'not_registered' | 'connecting' | 'connected' | 'error';
  driverDetail?: string;
  permissions: Permissions | null;
  microphone?: 'granted' | 'denied' | 'unknown';
  tier: TierId | null;
  /** The best profile this machine runs (Windows weighs graphics memory too). */
  detectedTier?: TierId | null;
  profile: string | null;
  models: { role: string; name: string; state: 'absent' | 'downloading' | 'cold' | 'loading' | 'warm' | 'error'; detail?: string }[];
  voice: 'absent' | 'ready' | 'error';
  /** The language Wayward listens and answers in (resolved from Settings › Voice › Language). */
  language?: string;
  /** A speech model being downloaded for that language ("Multilingual dictation"). */
  voiceDownloading?: string;
  task: { taskId: string; phase: TaskPhase; request: string } | null;
}

export interface Settings {
  autonomy: AutonomyLevel;
  speed: SpeedMode;
  pushToTalk: string; // combo, default "ctrl+alt+space"
  /** Keep the mic on and answer to `wakeWord`; a natural pause sends. */
  alwaysListening: boolean;
  /** The name Wayward answers to, with or without "hey" (default "Wayward"). */
  wakeWord: string;
  /** Learn the user's voice and, where no name is needed, ignore other voices nearby. */
  voiceMatch: boolean;
  /**
   * The language Wayward listens and answers in: a code from LANGUAGES ("de"),
   * or "auto" for the system's language (English when Wayward doesn't speak it).
   * Each language other than English downloads its speech model on first use.
   */
  language?: string;
  stopHotkey: string; // default "ctrl+alt+escape"
  approveHotkey: string; // default "ctrl+alt+return"
  tierOverride: TierId | null;
  /** OpenAI-compatible endpoint used instead of / in addition to local models. */
  endpoint: {
    url: string;
    model: string;
    /**
     * Name of the API key: one Wayward.app stored (Settings › Models), else an
     * environment variable of that name.
     */
    apiKeyRef?: string;
    /** The provider preset it was set up from (`PROVIDERS`), for Settings. */
    provider?: string;
    role: 'escalation' | 'primary';
    /** The model accepts OpenAI image_url parts, so a primary endpoint is sent screenshots. */
    vision?: boolean;
  } | null;
  denyApps: string[]; // bundle ids
  allowedUrlSchemes: string[]; // beyond http/https/mailto
  speakResults: boolean;
  memoryEnabled: boolean;
  auditRetentionDays: number;
  showAgentCursor: boolean;
  /**
   * Attach a screenshot of the front window to every pilot turn, not only after
   * `look`. Needs a vision model; costs prompt time each turn (docs/research/always-screen.md).
   */
  alwaysSendScreen?: boolean;
  onboarded: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  autonomy: 'auto',
  speed: 'balanced',
  pushToTalk: 'ctrl+alt+space',
  alwaysListening: true,
  wakeWord: 'Wayward',
  voiceMatch: true,
  language: 'auto',
  stopHotkey: 'ctrl+alt+escape',
  approveHotkey: 'ctrl+alt+return',
  tierOverride: null,
  endpoint: null,
  denyApps: [],
  allowedUrlSchemes: [],
  speakResults: false,
  memoryEnabled: true,
  auditRetentionDays: 30,
  showAgentCursor: true,
  alwaysSendScreen: false,
  onboarded: false,
};

export interface CalibrationResult {
  tier: TierId;
  prefillTokPerSec: number | null;
  decodeTokPerSec: number | null;
  chip: string;
  memBytes: number;
}
