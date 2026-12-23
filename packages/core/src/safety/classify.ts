// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Deterministic action classifier (PLAN §5.5). Runs after the pilot and before
 * the driver. It never consults model output beyond the action itself: what
 * an action does is resolved from the AX tree, the app and fixed tables.
 *
 * Ported in spirit from Minnow's src/lib/permissions.mjs (classify → decide),
 * with desktop branches and resolve-before-classify.
 */

import type { AppInfo, AutonomyLevel, AXNode, RiskClass, ScriptInfo, Snapshot } from '@wayward/protocol';
import type { Action } from '../dsl/actions.ts';
import {
  BROWSERS,
  FLOOR_APPS,
  FLOOR_SETTINGS_PANES,
  IRREVERSIBLE_WORDS,
  matchRiskWord,
  NOTABLE_WORDS,
  RETURN_SENDS,
  SENSITIVE_APPS,
  SETTINGS_APPS,
  SHORTCUTS,
  SHORTCUTS_WIN,
  TERMINAL_APPS,
  WIN_COMMAND_KEYS,
  WIN_FLOOR_SETTINGS_PANES,
} from './lists.ts';
import { appKeys, currentOS, onDenyList } from '../platform.ts';

export interface SafetyContext {
  /** The user's request, verbatim. */
  request: string;
  /** Latest snapshot of the frontmost app (may be stale by one action). */
  snapshot: Snapshot | null;
  frontmost: AppInfo | null;
  /** Any node the task has seen, by id (snapshots and find results). */
  lookup: (id: number) => AXNode | undefined;
  autonomy: AutonomyLevel;
  denyApps: readonly string[];
  allowedUrlSchemes: readonly string[];
  scripts: readonly ScriptInfo[];
  /** Bundle ids of sensitive apps whose content this task has read. */
  sensitiveSources: ReadonlySet<string>;
  /** Path fragments that mark Wayward's own config, logs and bundle. */
  protectedPaths: readonly string[];
  /** For coordinate clicks: the hit-tested element (filled in by the executor before classification). */
  hit?: { node: AXNode | null; app: AppInfo | null };
  /** For app opens: the resolved bundle id, when known. */
  resolvedBundleId?: string;
  /** For app opens on Windows: the program that id starts, when known. */
  resolvedExe?: string | null;
}

export interface Classification {
  risk: RiskClass;
  reason: string;
  /** What the action resolves to, in words ("Send", "Move to Trash"). */
  effect: string;
  verb: string | null;
  facts: { label: string; value: string }[];
  /** Confirm without a countdown under Auto (Shortcuts); Full still proceeds. */
  alwaysConfirm?: boolean;
}

export interface Decision extends Classification {
  /** 'deny' for floor; 'confirm' shows a card; 'proceed' runs. */
  verdict: 'proceed' | 'confirm' | 'deny';
  /** Countdown seconds for notable confirms under Auto; null means explicit approval. */
  countdownSec: number | null;
}

const local = (effect: string, reason = 'reversible, local'): Classification => ({ risk: 'local', reason, effect, verb: null, facts: [] });
const floor = (reason: string, effect = 'refused'): Classification => ({ risk: 'floor', reason, effect, verb: null, facts: [] });

const SCHEMES_ALWAYS = ['http', 'https', 'mailto'];
const SCHEMES_NEVER = [
  'javascript', 'file', 'x-apple.systempreferences', 'data', 'vbscript',
  // Windows handlers that run code, install software or reach system settings (windows-port.md §4.3).
  'ms-msdt', 'search-ms', 'search', 'ms-officecmd', 'ms-appinstaller', 'ms-settings', 'shell', 'res', 'mk', 'ms-its', 'its',
  'jnlp', 'microsoft-edge', 'ms-cxh', 'ms-windows-store',
];

const isWindows = () => currentOS() === 'win32';
const isExe = (app: AppInfo | null, exe: string) => !!app && appKeys(app).includes(`exe:${exe}`);

/** Windows places where typed text runs as a command: the Run box and File Explorer's address bar. */
function commandBox(app: AppInfo | null, ctx: SafetyContext, target: AXNode | undefined): string | null {
  if (!isWindows() || !isExe(app, 'explorer.exe')) return null;
  if (/^run$/i.test(windowTitle(ctx).trim())) return 'the Run box';
  if (target && isTextEntry(target) && /^(address|address bar|adresse|dirección|indirizzo)\b/i.test(target.label ?? '')) return "File Explorer's address bar";
  return null;
}

function appOfTarget(ctx: SafetyContext): AppInfo | null {
  return ctx.hit?.app ?? ctx.snapshot?.app ?? ctx.frontmost;
}

function windowTitle(ctx: SafetyContext): string {
  return ctx.snapshot?.window?.title ?? '';
}

/** Floor checks that apply to any action acting inside an app. */
function floorForApp(app: AppInfo | null, ctx: SafetyContext): Classification | null {
  if (!app) return null;
  if (FLOOR_APPS.has(app) || /tcc|securityagent/i.test(app.name) || (isWindows() && /^(user account control|windows security)$/i.test(app.name))) {
    return floor(`Wayward never acts in ${app.name}`);
  }
  if (onDenyList(ctx.denyApps, app)) return floor(`${app.name} is on your deny list`);
  if (SETTINGS_APPS.has(app)) {
    const title = windowTitle(ctx);
    const paneText = `${title} ${ctx.snapshot?.nodes.filter((n) => n.role === 'AXHeading' || n.selected).map((n) => n.label ?? '').join(' ') ?? ''}`;
    const panes = isWindows() ? WIN_FLOOR_SETTINGS_PANES : FLOOR_SETTINGS_PANES;
    if (panes.some((re) => re.test(paneText))) return floor(`Wayward never changes ${title || 'privacy and security settings'}`);
  }
  return null;
}

function mentionsProtectedPath(text: string, ctx: SafetyContext): boolean {
  // Windows paths may use either separator; compare with forward slashes.
  const lower = text.toLowerCase().replace(/\\/g, '/');
  return ctx.protectedPaths.some((p) => p && lower.includes(p.toLowerCase().replace(/\\/g, '/')));
}

function isTextEntry(node: AXNode | undefined): boolean {
  return !!node && /^(AXTextField|AXTextArea|AXComboBox|AXSearchField)$/.test(node.role);
}

/** Key facts for the confirm card: recipient, subject, count, amount. */
function gatherFacts(ctx: SafetyContext, effect: string, target?: AXNode | null): { label: string; value: string }[] {
  const facts: { label: string; value: string }[] = [];
  const app = appOfTarget(ctx);
  if (app) facts.push({ label: 'App', value: app.name });
  const nodes = ctx.snapshot?.nodes ?? [];
  const field = (re: RegExp) => nodes.find((n) => isTextEntry(n) && re.test(n.label ?? n.placeholder ?? ''))?.value;
  const to = field(/^(to|an|à|para|a|aan|宛先|收件人)\b/i);
  if (to) facts.push({ label: 'To', value: to });
  const cc = field(/^(cc)\b/i);
  if (cc) facts.push({ label: 'Cc', value: cc });
  const subject = field(/^(subject|betreff|objet|asunto|oggetto|onderwerp|件名|主题)\b/i);
  if (subject) facts.push({ label: 'Subject', value: subject });
  if (app && RETURN_SENDS.has(app) && ctx.snapshot?.window?.title) facts.push({ label: 'Conversation', value: ctx.snapshot.window.title });
  if (/trash|delete|remove|archive/i.test(effect)) {
    const selected = nodes.filter((n) => n.selected && (n.role === 'AXRow' || n.role === 'AXCell')).length;
    if (selected > 0) facts.push({ label: 'Items', value: String(selected) });
  }
  if (/buy|pay|purchase|order|checkout|transfer/i.test(effect)) {
    const amount = nodes
      .map((n) => `${n.label ?? ''} ${n.value ?? ''}`)
      .map((t) => /(?:[$€£¥]\s?\d[\d,.]*|\d[\d,.]*\s?(?:USD|EUR|GBP|€|\$))/.exec(t)?.[0])
      .find(Boolean);
    if (amount) facts.push({ label: 'Amount', value: amount });
  }
  if (target?.label && !facts.some((f) => f.value === target.label)) facts.push({ label: 'Control', value: target.label });
  return facts;
}

/** Classifies a control by its label (and app/role context). */
function classifyControl(node: AXNode | null | undefined, ctx: SafetyContext, how: string): Classification {
  const app = appOfTarget(ctx);
  const f = floorForApp(app, ctx);
  if (f) return f;
  if (!node) {
    // A coordinate click that hit nothing accessible: confirm in apps where clicks can do damage.
    if (app && (SENSITIVE_APPS.has(app) || BROWSERS.has(app) || SETTINGS_APPS.has(app))) {
      return { risk: 'notable', reason: `${how} on an unlabelled spot in ${app.name}`, effect: `Click in ${app.name}`, verb: 'click', facts: gatherFacts(ctx, 'click') };
    }
    return local(`${how} on an unlabelled spot`);
  }
  if (node.secure) return floor('Wayward never acts on password fields');
  const label = [node.label, node.ident, node.role === 'AXMenuItem' ? node.value : undefined].filter(Boolean).join(' ');
  const irreversible = matchRiskWord(label, IRREVERSIBLE_WORDS);
  if (irreversible) {
    const effect = node.label ?? irreversible.verb;
    return { risk: 'irreversible', reason: `"${effect}" is irreversible or external`, effect, verb: irreversible.verb, facts: gatherFacts(ctx, effect, node) };
  }
  const notable = matchRiskWord(label, NOTABLE_WORDS);
  if (notable) {
    const effect = node.label ?? notable.verb;
    return { risk: 'notable', reason: `"${effect}" changes things you may want back`, effect, verb: notable.verb, facts: gatherFacts(ctx, effect, node) };
  }
  if (app && SETTINGS_APPS.has(app) && /CheckBox|Switch|PopUp|Slider|RadioButton|Button/.test(`${node.role}${node.subrole ?? ''}`)) {
    return { risk: 'notable', reason: 'changes a system setting', effect: `Change "${node.label ?? 'setting'}"`, verb: 'change', facts: gatherFacts(ctx, 'setting', node) };
  }
  return local(`${how} "${node.label ?? node.role}"`);
}

/** Resolves what a key combo will do in the focused context (Return → default button, etc.). */
function resolveKey(combo: string, ctx: SafetyContext): { label: string; node: AXNode | null } | null {
  const app = appOfTarget(ctx);
  const snap = ctx.snapshot;
  const focused = snap?.focusedId != null ? ctx.lookup(snap.focusedId) : undefined;
  const table = (isWindows() ? SHORTCUTS_WIN : SHORTCUTS)[combo];
  const sendCombo = isWindows() ? 'ctrl+return' : 'cmd+return';
  if (table && app) {
    const keys = appKeys(app);
    for (const entry of table) {
      const { apps } = entry;
      if (apps === 'any' || keys.some((k) => apps?.has(k))) return { label: entry.label, node: null };
    }
  }
  if (combo === 'return' || combo === 'space' || combo === sendCombo) {
    if (focused && /Button|MenuItem|Link|CheckBox|RadioButton|Row/.test(focused.role)) return { label: focused.label ?? focused.role, node: focused };
    if (combo !== 'space') {
      if (app && RETURN_SENDS.has(app) && isTextEntry(focused) && combo === 'return') return { label: 'Send message', node: null };
      const multiLine = focused?.role === 'AXTextArea';
      if (!multiLine || combo === sendCombo) {
        const def = snap?.window?.defaultButton != null ? ctx.lookup(snap.window.defaultButton) : undefined;
        if (def) return { label: def.label ?? 'default button', node: def };
        // Windows dialogs often expose no default button. When an enabled button could be
        // the one Return presses and its label is irreversible, judge Return as that button.
        if (isWindows() && !focused?.role.match(/Button|Link|MenuItem/)) {
          const risky = (snap?.nodes ?? []).filter((n) => n.role === 'AXButton' && n.enabled && matchRiskWord(n.label ?? '', IRREVERSIBLE_WORDS));
          if (risky.length === 1) return { label: risky[0].label ?? 'button', node: risky[0] };
          if (risky.length > 1) return { label: risky.map((n) => n.label).join(' or '), node: null };
        }
      }
    }
  }
  if (combo === 'escape') {
    const cancel = snap?.window?.cancelButton != null ? ctx.lookup(snap.window.cancelButton) : undefined;
    if (cancel) return { label: cancel.label ?? 'Cancel', node: cancel };
  }
  return null;
}

function urlHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** True if the user's request names this domain (or its registrable part). */
function requestNamesHost(request: string, host: string): boolean {
  const r = request.toLowerCase();
  const parts = host.replace(/^www\./, '').split('.');
  const core = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
  return r.includes(host) || (core.length >= 3 && r.includes(core));
}

export function classify(action: Action, ctx: SafetyContext): Classification {
  const app = appOfTarget(ctx);
  switch (action.kind) {
    case 'ask':
    case 'done':
    case 'fail':
    case 'wait':
    case 'find':
    case 'look':
      return local(action.kind, 'no effect on the system');

    case 'press':
    case 'context': {
      const node = ctx.lookup(action.id);
      if (action.kind === 'context') {
        const f = floorForApp(app, ctx);
        return f ?? local('open context menu');
      }
      return classifyControl(node, ctx, 'press');
    }

    case 'click_point':
    case 'click_target':
      return classifyControl(ctx.hit?.node ?? null, ctx, 'click');

    case 'select':
    case 'scroll': {
      const f = floorForApp(app, ctx);
      return f ?? local(action.kind);
    }

    case 'drag': {
      const f = floorForApp(app, ctx);
      if (f) return f;
      if (app?.bundleId === 'com.apple.finder' || isExe(app, 'explorer.exe')) {
        const to = ctx.lookup(action.to);
        const effect = `Move items${to?.label ? ` to "${to.label}"` : ''}`;
        if (to && matchRiskWord(to.label ?? '', NOTABLE_WORDS)?.verb === 'move to trash') {
          return { risk: 'notable', reason: 'moves files to the Trash', effect, verb: 'move', facts: gatherFacts(ctx, 'trash', to) };
        }
        return { risk: 'notable', reason: 'moves files', effect, verb: 'move', facts: gatherFacts(ctx, effect, to) };
      }
      return local('drag');
    }

    case 'set':
    case 'type': {
      const f = floorForApp(app, ctx);
      if (f) return f;
      const target = action.kind === 'set' ? ctx.lookup(action.id) : ctx.snapshot?.focusedId != null ? ctx.lookup(ctx.snapshot.focusedId) : undefined;
      if (target?.secure) return floor('Wayward never types into password fields');
      if (mentionsProtectedPath(action.text, ctx)) return floor("Wayward never touches its own config, logs or app bundle");
      const box = commandBox(app, ctx, target);
      if (box) {
        return { risk: 'irreversible', reason: `text typed into ${box} runs as a command`, effect: `Type into ${box}`, verb: 'type', facts: [{ label: 'App', value: app!.name }, { label: 'Text', value: action.text.slice(0, 200) }] };
      }
      if (app && TERMINAL_APPS.has(app)) {
        return { risk: 'irreversible', reason: 'text typed into a terminal can run commands', effect: `Type into ${app.name}`, verb: 'type', facts: [{ label: 'App', value: app.name }, { label: 'Text', value: action.text.slice(0, 200) }] };
      }
      if (action.kind === 'type' && /\n/.test(action.text) && app && RETURN_SENDS.has(app)) {
        return { risk: 'irreversible', reason: 'a newline sends the message', effect: 'Send message', verb: 'send', facts: gatherFacts(ctx, 'send') };
      }
      if (app && ctx.sensitiveSources.size && !ctx.sensitiveSources.has(app.bundleId)) {
        return { risk: 'notable', reason: `may copy content from ${[...ctx.sensitiveSources].join(', ')} into ${app.name}`, effect: `Type into ${app.name}`, verb: 'type', facts: [{ label: 'App', value: app.name }, { label: 'Text', value: action.text.slice(0, 200) }] };
      }
      return local(action.kind === 'set' ? `set "${target?.label ?? 'field'}"` : 'type text');
    }

    case 'key': {
      const f = floorForApp(app, ctx);
      if (f) return f;
      if (isWindows() && WIN_COMMAND_KEYS.has(action.combo)) {
        return { risk: 'irreversible', reason: 'opens the Run box, where typed text runs as a command', effect: 'Open the Run box', verb: 'run', facts: [] };
      }
      if (action.combo === 'return' && commandBox(app, ctx, ctx.snapshot?.focusedId != null ? ctx.lookup(ctx.snapshot.focusedId) : undefined)) {
        return { risk: 'irreversible', reason: 'Return runs what was typed as a command', effect: 'Run command', verb: 'run', facts: [{ label: 'App', value: app!.name }] };
      }
      if (app && TERMINAL_APPS.has(app) && /^(return|ctrl\+c|ctrl\+d|ctrl\+z)$/.test(action.combo)) {
        return { risk: 'irreversible', reason: 'runs the command line in the terminal', effect: 'Run terminal command', verb: 'run', facts: [{ label: 'App', value: app.name }] };
      }
      const resolved = resolveKey(action.combo, ctx);
      if (resolved) {
        const c = classifyControl(resolved.node ?? { id: -1, parent: null, depth: 0, role: 'AXButton', label: resolved.label, enabled: true, focused: false, actions: ['Press'], frame: [0, 0, 0, 0], fp: '' }, ctx, `key ${action.combo} →`);
        return c.risk === 'local' ? local(`key ${action.combo} (${resolved.label})`) : { ...c, reason: `${action.combo} would ${c.effect}: ${c.reason}` };
      }
      return local(`key ${action.combo}`);
    }

    case 'menu': {
      const f = floorForApp(app, ctx);
      if (f) return f;
      const item = action.path[action.path.length - 1];
      return classifyControl({ id: -1, parent: null, depth: 0, role: 'AXMenuItem', label: item, enabled: true, focused: false, actions: ['Press'], frame: [0, 0, 0, 0], fp: '' }, ctx, 'menu');
    }

    case 'open_app': {
      const target = { bundleId: ctx.resolvedBundleId ?? action.app, exe: ctx.resolvedExe };
      if (FLOOR_APPS.has(target) || /1password|bitwarden|keychain|passwords|keepass|lastpass|dashlane/i.test(action.app)) return floor(`Wayward never opens ${action.app}`);
      if (onDenyList(ctx.denyApps, target)) return floor(`${action.app} is on your deny list`);
      return local(`open ${action.app}`);
    }

    case 'open_url': {
      const m = /^([a-z][a-z0-9+.-]*):/i.exec(action.url);
      const scheme = m?.[1].toLowerCase() ?? '';
      if (!scheme || SCHEMES_NEVER.includes(scheme)) return floor(`URL scheme "${scheme || 'none'}" is not allowed`);
      if (!SCHEMES_ALWAYS.includes(scheme) && !ctx.allowedUrlSchemes.includes(scheme)) return floor(`URL scheme "${scheme}" is not on your allowlist`);
      if (mentionsProtectedPath(action.url, ctx)) return floor("Wayward never touches its own config, logs or app bundle");
      const host = urlHost(action.url);
      if (ctx.sensitiveSources.size && host && !requestNamesHost(ctx.request, host)) {
        return { risk: 'irreversible', reason: `this task read ${[...ctx.sensitiveSources].join(', ')}; ${host} was not named in your request`, effect: `Open ${host}`, verb: 'open', facts: [{ label: 'URL', value: action.url.slice(0, 200) }] };
      }
      if (scheme === 'mailto') return local('open a mail draft');
      return local(`open ${host ?? action.url}`);
    }

    case 'script': {
      const info = ctx.scripts.find((s) => s.id === action.id);
      if (!info) return floor(`"${action.id}" is not in the vetted script library`);
      for (const v of Object.values(action.params)) if (mentionsProtectedPath(v, ctx)) return floor("Wayward never touches its own config, logs or app bundle");
      const facts = Object.entries(action.params).map(([label, value]) => ({ label, value }));
      if (info.risk === 'local') return local(info.summary);
      return { risk: info.risk, reason: info.summary, effect: info.summary, verb: info.id.split('.').pop()!.replace(/_/g, ' '), facts, alwaysConfirm: info.id === 'shortcuts.run' };
    }

    case 'shortcut':
      return { risk: 'notable', reason: 'runs one of your Shortcuts, which can do anything', effect: `Run Shortcut "${action.name}"`, verb: 'run', facts: [{ label: 'Shortcut', value: action.name }], alwaysConfirm: true };
  }
}

/**
 * Applies the autonomy level to a classification. Full asks about nothing:
 * every action short of the floor proceeds (and is audited). The floor is
 * never a question; it is refused at every level.
 */
export function decide(c: Classification, autonomy: AutonomyLevel, countdownSec = 3): Decision {
  switch (c.risk) {
    case 'floor':
      return { ...c, verdict: 'deny', countdownSec: null };
    case 'irreversible':
      if (autonomy === 'full') return { ...c, verdict: 'proceed', countdownSec: null };
      return { ...c, verdict: 'confirm', countdownSec: null };
    case 'notable':
      if (autonomy === 'full') return { ...c, verdict: 'proceed', countdownSec: null };
      return { ...c, verdict: 'confirm', countdownSec: autonomy === 'ask' || c.alwaysConfirm ? null : countdownSec };
    case 'local':
      return { ...c, verdict: 'proceed', countdownSec: null };
  }
}

export function classifyAndDecide(action: Action, ctx: SafetyContext): Decision {
  return decide(classify(action, ctx), ctx.autonomy);
}
