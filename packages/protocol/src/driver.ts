// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * WaywardDriver wire protocol, v1.
 *
 * Transport: JSON objects. Over XPC each message is one UTF-8 JSON document in
 * an NSData; over the `wayward-bridge` stdio relay (and `WaywardDriver --stdio`
 * in development) each message is one line of JSON.
 *
 *   request  core → driver   { id, method, params }
 *   response driver → core   { id, result } | { id, error: { code, message } }
 *   event    driver → core   { event, data }
 *
 * Coordinates are global points, origin at the top-left of the main display,
 * y growing downward (the CGEvent / AX convention). They may be negative.
 *
 * This file is the source of truth; native/driver-macos mirrors it.
 */

export const DRIVER_PROTOCOL_VERSION = 1;
export const DRIVER_MACH_SERVICE = 'com.wayward.driver';

export type Rect = [x: number, y: number, w: number, h: number];
export type Point = { x: number; y: number };

export type DriverErrorCode =
  | 'bad_request' // unknown method or invalid params
  | 'not_permitted' // macOS: a grant (Accessibility, Screen Recording, …) is missing; Windows: the app runs as administrator
  | 'floor' // refused by a floor rule; message says which
  | 'stale' // element id unknown or its fingerprint no longer matches
  | 'secure_input' // the target holds secure input / focused element is secure
  | 'timeout' // AX messaging timed out
  | 'not_found'
  | 'failed'; // the action ran and had no effect, or the OS refused it

export interface DriverRequest<M extends keyof DriverMethods = keyof DriverMethods> {
  id: number;
  method: M;
  params: DriverMethods[M]['params'];
}
export interface DriverResponse {
  id: number;
  result?: unknown;
  error?: { code: DriverErrorCode; message: string };
}
export interface DriverEventMessage {
  event: keyof DriverEvents;
  data: unknown;
}

// ── Accessibility nodes ─────────────────────────────────────────────────────

export interface AXNode {
  /** Stable for the life of the driver process while the element exists. Same element ⇒ same id across snapshots. */
  id: number;
  parent: number | null;
  depth: number;
  role: string; // AXButton, AXTextField, …
  subrole?: string;
  /** Best human label: AXTitle, AXDescription, AXLabel, AXHelp, or linked AXTitleUIElement, in that order. */
  label?: string;
  /** AXValue as text, truncated to 200 chars. Never present for secure fields. */
  value?: string;
  placeholder?: string;
  /** AXIdentifier when the app sets one. */
  ident?: string;
  enabled: boolean;
  focused: boolean;
  selected?: boolean;
  /** For checkboxes/switches/radio: 0 | 1 | 2(mixed). */
  checked?: number;
  /** AX actions supported, without the AX prefix: Press, ShowMenu, Increment, Confirm, Pick, … */
  actions: string[];
  frame: Rect;
  /** Fingerprint: hash of role + label + ancestor role path. Used to detect recycled elements. */
  fp: string;
  /** Count of children omitted (collapsed list rows, off-viewport). */
  more?: number;
  secure?: boolean;
  /** URL for AXLink / web areas, when available. */
  url?: string;
}

export interface AppInfo {
  pid: number;
  bundleId: string;
  name: string;
  active: boolean;
  hidden: boolean;
  /** Windows only: path of the program. bundleId may be an AppUserModelID that does not name it ("Chrome"). */
  exe?: string | null;
}

export interface InstalledApp {
  name: string;
  id: string;
  exe?: string | null;
}

export interface WindowInfo {
  title: string;
  frame: Rect;
  /** id of the window's AXDefaultButton / AXCancelButton in this snapshot, if any. */
  defaultButton?: number;
  cancelButton?: number;
  modal?: boolean;
  /** AXDocument path or URL when present. */
  document?: string;
}

export interface Snapshot {
  snapshotId: number;
  app: AppInfo;
  window: WindowInfo | null;
  focusedId: number | null;
  nodes: AXNode[];
  truncated: boolean;
  elapsedMs: number;
}

export interface Permissions {
  accessibility: boolean;
  screenRecording: boolean;
  inputMonitoring: boolean;
}

export type PermissionKind = 'accessibility' | 'screenRecording' | 'inputMonitoring' | 'automation' | 'microphone';

export interface DisplayInfo {
  id: number;
  frame: Rect;
  scale: number;
  main: boolean;
}

// ── Methods ─────────────────────────────────────────────────────────────────

export interface DriverMethods {
  hello: {
    params: { client: string; protocol: number };
    result: { protocol: number; version: string; pid: number; permissions: Permissions; system: SystemInfo };
  };
  'permissions.status': { params: Record<string, never>; result: Permissions };
  /** Triggers the system prompt where macOS has one (AX, screen capture); otherwise opens Settings. */
  'permissions.request': { params: { kind: PermissionKind }; result: { opened: boolean; restarting?: boolean } };
  /**
   * Removes Wayward's privacy-database entry for an Accessibility or Screen Recording grant
   * (`tccutil reset`), then asks again. For entries macOS won't turn on, or that grant the
   * wrong thing. With `restarting`, the driver exits and asks from a fresh process.
   */
  'permissions.reset': { params: { kind: 'accessibility' | 'screenRecording' }; result: { reset: boolean; restarting: boolean; opened?: boolean } };
  'permissions.open': { params: { kind: PermissionKind }; result: { opened: boolean } };

  'system.info': { params: Record<string, never>; result: SystemInfo };

  'apps.list': { params: Record<string, never>; result: AppInfo[] };
  /** Windows only: installed apps as the Start menu lists them; id is what apps.open takes, exe the program it starts, when known. */
  'apps.installed': { params: Record<string, never>; result: InstalledApp[] };
  'apps.frontmost': { params: Record<string, never>; result: AppInfo | null };
  'apps.activate': { params: { bundleId?: string; pid?: number }; result: { ok: true } };
  /** Launches (or activates) by bundle id; waits until it is frontmost or timeoutMs. */
  'apps.open': { params: { bundleId: string; timeoutMs?: number }; result: AppInfo };
  /** Scheme allowlist is enforced in core *and* here: http, https, mailto + allowedSchemes. */
  'apps.openURL': { params: { url: string; bundleId?: string; allowedSchemes?: string[] }; result: { ok: true } };

  'ax.snapshot': {
    params: {
      pid?: number; // default: frontmost app
      scope?: 'window' | 'app' | 'menubar';
      maxNodes?: number; // default 400
      viewportOnly?: boolean; // default true: drop nodes whose frame is outside the window/screen
      maxDepth?: number; // default 40
    };
    result: Snapshot;
  };
  'ax.find': {
    params: { query: string; pid?: number; role?: string; maxResults?: number };
    result: { nodes: AXNode[]; elapsedMs: number };
  };
  'ax.elementAt': { params: Point; result: { node: AXNode | null; app: AppInfo | null } };
  /**
   * Re-validates fp. Falls back to an occlusion-checked click at frame center when the AX action
   * is refused. `click: true` skips the AX action and only clicks (Press only): core asks for it
   * when an AX press reported success but changed nothing. `blocked` means the app stopped
   * answering after the action (usually it opened a modal), so the effect cannot be read yet.
   */
  'ax.perform': {
    params: { id: number; fp?: string; action?: string /* default Press */; click?: boolean };
    result: { ok: true; method: 'ax' | 'click'; blocked?: boolean };
  };
  /** Verifies the value stuck; falls back to focus + select-all + paste. */
  'ax.setValue': { params: { id: number; fp?: string; value: string }; result: { ok: true; method: 'ax' | 'paste' } };
  'ax.focus': { params: { id: number; fp?: string }; result: { ok: true } };
  'ax.select': { params: { id: number; fp?: string; start: number; length: number }; result: { ok: true } };
  'ax.showMenu': { params: { id: number; fp?: string }; result: { ok: true } };
  /** Presses a menu-bar path, e.g. ["File", "Export…"]. Matching is case-insensitive, ignores trailing "…"/"...". */
  'ax.menu': { params: { pid?: number; path: string[] }; result: { ok: true } };
  /** macOS: press the app's menu item whose key equivalent is ⌘<key> (⌘ alone), e.g. key "q" for Quit. Drivers before 0.1.5 answer bad_request. */
  'ax.menuShortcut': { params: { pid?: number; key: string }; result: { ok: true; title: string } };
  'ax.scroll': { params: { id: number; direction: 'up' | 'down' | 'left' | 'right'; amount: number }; result: { ok: true } };

  'input.click': {
    params: Point & { button?: 'left' | 'right' | 'middle'; count?: number; modifiers?: Modifier[] };
    result: { ok: true };
  };
  'input.move': { params: Point; result: { ok: true } };
  'input.drag': { params: { from: Point; to: Point; steps?: number; modifiers?: Modifier[] }; result: { ok: true } };
  'input.scroll': { params: Point & { dx: number; dy: number }; result: { ok: true } };
  /** combo like "cmd+shift+4", "return", "escape", "f5", "space". Mapped through the current keyboard layout. */
  'input.keys': { params: { combo: string; repeat?: number }; result: { ok: true } };
  /** auto = keystrokes for short ASCII on a US-like layout without IME, else clipboard paste (saved/restored). */
  'input.type': { params: { text: string; method?: 'auto' | 'keys' | 'paste' }; result: { ok: true; method: 'keys' | 'paste' } };

  'screen.displays': { params: Record<string, never>; result: DisplayInfo[] };
  /** JPEG of a region (global points) or the frontmost window, downscaled so the long edge ≤ maxDimension px. Wayward's own windows excluded. */
  'screen.capture': {
    params: { region?: Rect; window?: 'frontmost'; maxDimension?: number; quality?: number };
    result: { jpegBase64: string; width: number; height: number; region: Rect };
  };
  /** Waits until AX notifications are quiet for quietMs and the frame stops changing, or timeoutMs. */
  'screen.settle': { params: { timeoutMs?: number; quietMs?: number }; result: { settled: boolean; elapsedMs: number } };

  /** Carbon hotkey; emits `hotkey` events with phase down/up. combo like "ctrl+alt+space". */
  'hotkeys.register': { params: { id: string; combo: string }; result: { ok: true } };
  'hotkeys.unregister': { params: { id: string }; result: { ok: true } };

  /** Marks a task running: enables the user-activity watch, AXEnhancedUserInterface for Chromium targets, capture. */
  'task.begin': { params: { taskId: string }; result: { ok: true } };
  /** Ends it: restores AX flags, releases keys/buttons, stops capture. */
  'task.end': { params: { taskId: string }; result: { ok: true } };

  'clipboard.get': { params: Record<string, never>; result: { text: string | null } };
  'clipboard.set': { params: { text: string }; result: { ok: true } };

  /** Vetted, parameterized library only. No free-form AppleScript. */
  'script.run': { params: { id: string; params: Record<string, string> }; result: { ok: true; output?: string } };
  'script.list': { params: Record<string, never>; result: ScriptInfo[] };

  /** Overlay drawing is done by Wayward.app; the driver exposes the secure-input owner so core can explain refusals. */
  'secure.status': { params: Record<string, never>; result: { secureInput: boolean; pid: number | null } };

  /**
   * Has the running screen reader say `text` (macOS: an NSAccessibility
   * announcement, which VoiceOver speaks whichever app is in front). Wayward's
   * own windows never take focus, so their live regions alone go unheard.
   */
  'a11y.announce': { params: { text: string; assertive?: boolean }; result: { ok: true } };
}

export type Modifier = 'cmd' | 'shift' | 'alt' | 'ctrl' | 'fn';

export interface SystemInfo {
  chip: string; // "Apple M5 Max"
  memBytes: number;
  osVersion: string; // "26.6"
  cpuCores: number;
  /** Performance cores, when known. */
  pCores?: number;
  /** Windows: graphics adapters (DXGI), software renderers left out. */
  gpus?: GpuInfo[];
}

export interface GpuInfo {
  name: string;
  /** Dedicated video memory; on unified-memory PCs, what is set aside for graphics. */
  vramBytes: number;
  sharedBytes: number;
  vendorId: number;
}

export interface ScriptInfo {
  id: string;
  summary: string;
  params: { name: string; required: boolean; summary: string }[];
  /** Risk class the script is classified as by default. */
  risk: 'local' | 'notable' | 'irreversible';
}

// ── Events ──────────────────────────────────────────────────────────────────

export interface DriverEvents {
  hotkey: { id: string; phase: 'down' | 'up' };
  /** Untagged (real user) input during a task. Throttled to ≤ 4/s. */
  userActivity: { kind: 'mouse' | 'key' | 'scroll' };
  appActivated: AppInfo;
  /** Screen lock, sleep, fast user switch, screensaver. */
  session: { state: 'locked' | 'unlocked' | 'sleep' | 'wake' | 'switchedOut' | 'switchedIn' };
  memoryPressure: { level: 'normal' | 'warning' | 'critical' };
  permissions: Permissions;
  displays: DisplayInfo[];
}

export type DriverMethodName = keyof DriverMethods;
export type Params<M extends DriverMethodName> = DriverMethods[M]['params'];
export type Result<M extends DriverMethodName> = DriverMethods[M]['result'];
