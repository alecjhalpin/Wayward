// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Turns driver snapshots into compact text observations (PLAN §3.4.3) and
 * append-only diffs between steps (≈ 50–150 tokens each).
 *
 *   App: Mail · Window "New Message" (modal)
 *   focus #12
 *   #4 button "Send" default
 *   #9 textfield "To:" ="dana@…"
 *    #10 text "Subject"
 */

import type { AXNode, Snapshot } from '@wayward/protocol';

const ROLE_NAMES: Record<string, string> = {
  AXButton: 'button',
  AXTextField: 'textfield',
  AXTextArea: 'textarea',
  AXSecureTextField: 'password',
  AXStaticText: 'text',
  AXCheckBox: 'checkbox',
  AXRadioButton: 'radio',
  AXPopUpButton: 'popup',
  AXMenuButton: 'menubutton',
  AXComboBox: 'combobox',
  AXSlider: 'slider',
  AXIncrementor: 'stepper',
  AXLink: 'link',
  AXImage: 'image',
  AXHeading: 'heading',
  AXRow: 'row',
  AXCell: 'cell',
  AXColumn: 'column',
  AXList: 'list',
  AXTable: 'table',
  AXOutline: 'outline',
  AXTabGroup: 'tabs',
  AXTab: 'tab',
  AXToolbar: 'toolbar',
  AXGroup: 'group',
  AXScrollArea: 'scroll',
  AXWebArea: 'web',
  AXMenu: 'menu',
  AXMenuItem: 'menuitem',
  AXMenuBarItem: 'menubar',
  AXDisclosureTriangle: 'disclosure',
  AXSplitGroup: 'split',
  AXSheet: 'sheet',
  AXDialog: 'dialog',
  AXWindow: 'window',
  AXColorWell: 'colorwell',
  AXDateField: 'datefield',
  AXLevelIndicator: 'level',
  AXProgressIndicator: 'progress',
  AXValueIndicator: 'value',
  AXCollection: 'collection',
  AXSegmentedControl: 'segments',
};

const SUBROLE_NAMES: Record<string, string> = {
  AXSearchField: 'searchfield',
  AXSwitch: 'switch',
  AXToggle: 'toggle',
  AXSecureTextField: 'password',
  AXTabButton: 'tab',
  AXCloseButton: 'closebutton',
  AXMinimizeButton: 'minimizebutton',
  AXFullScreenButton: 'fullscreenbutton',
  AXSortButton: 'sortbutton',
  AXOutlineRow: 'row',
  AXTableRow: 'row',
  AXLandmarkNavigation: 'nav',
  AXLandmarkMain: 'main',
  AXLandmarkSearch: 'search',
  AXLandmarkBanner: 'banner',
};

export function roleName(node: Pick<AXNode, 'role' | 'subrole'>): string {
  if (node.subrole && SUBROLE_NAMES[node.subrole]) return SUBROLE_NAMES[node.subrole];
  return ROLE_NAMES[node.role] ?? node.role.replace(/^AX/, '').toLowerCase();
}

/** Rough token estimate for Qwen-family tokenizers on this kind of text. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.4);
}

function clip(text: string, max: number): string {
  // Line breaks stay visible as \n (as actions write them): a correct multi-line note must not read as one line.
  const flat = text.replace(/\r?\n/g, '\\n').replace(/\s+/g, ' ').replace(/(?:\s*\\n\s*)+$/, '').replace(/^(?:\s*\\n\s*)+/, '').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function q(text: string): string {
  return `"${text.replace(/"/g, "'")}"`;
}

const INTERACTIVE = /^(AXButton|AXTextField|AXTextArea|AXSecureTextField|AXCheckBox|AXRadioButton|AXPopUpButton|AXMenuButton|AXComboBox|AXSlider|AXIncrementor|AXLink|AXRow|AXCell|AXTab|AXMenuItem|AXMenuBarItem|AXDisclosureTriangle|AXColorWell|AXDateField|AXSegmentedControl)$/;

export function isInteractive(node: AXNode): boolean {
  return INTERACTIVE.test(node.role) || node.actions.includes('Press') || node.actions.includes('Confirm');
}

/** One node as a line (without indentation). */
export function formatNode(node: AXNode, extras: { isDefault?: boolean; isCancel?: boolean } = {}): string {
  const parts = [`#${node.id}`, roleName(node)];
  const label = node.label ? clip(node.label, 70) : '';
  const value = !node.secure && node.value != null ? clip(node.value, 90) : '';
  if (label) parts.push(q(label));
  if (value && value !== label) parts.push(`=${q(value)}`);
  if (!label && !value && node.placeholder) parts.push(`placeholder ${q(clip(node.placeholder, 50))}`);
  if (node.checked != null) parts.push(node.checked === 1 ? 'on' : node.checked === 2 ? 'mixed' : 'off');
  if (node.selected) parts.push('selected');
  if (node.focused) parts.push('focused');
  if (!node.enabled) parts.push('disabled');
  if (extras.isDefault) parts.push('default');
  if (extras.isCancel) parts.push('cancel');
  if (node.secure) parts.push('secure');
  if (node.url && node.role === 'AXLink') parts.push(`→ ${clip(node.url, 60)}`);
  if (node.more) parts.push(`(+${node.more} more)`);
  return parts.join(' ');
}

export function header(snapshot: Snapshot): string {
  const { app, window } = snapshot;
  const win = window ? ` · Window ${q(clip(window.title || 'untitled', 80))}${window.modal ? ' (modal)' : ''}` : ' · no window';
  const doc = window?.document ? ` · ${clip(window.document.replace(/^file:\/\//, ''), 80)}` : '';
  return `App: ${app.name} (${app.bundleId})${win}${doc}`;
}

/** Priority for keeping a node when over budget: higher survives. */
function priority(node: AXNode, snapshot: Snapshot): number {
  if (node.id === snapshot.focusedId) return 100;
  if (node.id === snapshot.window?.defaultButton || node.id === snapshot.window?.cancelButton) return 90;
  let p = 10;
  if (isInteractive(node)) p += 40;
  if (node.label || node.value) p += 15;
  if (node.role === 'AXHeading' || node.role === 'AXWebArea') p += 20;
  if (node.role === 'AXStaticText') p -= 5;
  if (!node.enabled) p -= 10;
  p -= Math.min(20, node.depth);
  return p;
}

export interface ObservationOptions {
  maxTokens: number;
}

/** Full observation of a snapshot, within a token budget. */
export function compactObservation(snapshot: Snapshot, opts: ObservationOptions): { text: string; tokens: number; shown: Set<number> } {
  const head = header(snapshot);
  const focus = snapshot.focusedId != null ? `focus #${snapshot.focusedId}` : 'focus none';
  const minDepth = snapshot.nodes.reduce((m, n) => Math.min(m, n.depth), Infinity);
  const lines = snapshot.nodes.map((node) => ({
    node,
    text: `${' '.repeat(Math.min(8, Math.max(0, node.depth - minDepth)))}${formatNode(node, {
      isDefault: node.id === snapshot.window?.defaultButton,
      isCancel: node.id === snapshot.window?.cancelButton,
    })}`,
  }));

  const budget = opts.maxTokens - estimateTokens(`${head}\n${focus}\n`) - 12;
  let total = lines.reduce((s, l) => s + estimateTokens(l.text) + 1, 0);
  const keep = new Set(lines.map((l) => l.node.id));
  if (total > budget) {
    const ranked = [...lines].sort((a, b) => priority(a.node, snapshot) - priority(b.node, snapshot));
    for (const l of ranked) {
      if (total <= budget) break;
      if (l.node.id === snapshot.focusedId) continue;
      keep.delete(l.node.id);
      total -= estimateTokens(l.text) + 1;
    }
  }
  const omitted = lines.length - keep.size;
  const body = lines.filter((l) => keep.has(l.node.id)).map((l) => l.text);
  if (omitted > 0 || snapshot.truncated) {
    body.push(`… ${omitted > 0 ? `${omitted} more elements hidden` : 'tree truncated'}; use find "…" to locate others`);
  }
  if (!body.length) body.push('(no accessible elements: the app may not support accessibility; use look or keyboard shortcuts)');
  const text = [head, focus, ...body].join('\n');
  return { text, tokens: estimateTokens(text), shown: keep };
}

function sameNode(a: AXNode, b: AXNode): boolean {
  return (
    a.role === b.role &&
    a.label === b.label &&
    a.value === b.value &&
    a.enabled === b.enabled &&
    a.focused === b.focused &&
    a.selected === b.selected &&
    a.checked === b.checked &&
    a.more === b.more
  );
}

export interface DiffResult {
  text: string;
  tokens: number;
  /** True when the diff fell back to a full observation (new app/window or large change). */
  full: boolean;
  changed: number;
  shown: Set<number>;
}

/**
 * Append-only diff between the previous and the current snapshot. Falls back to
 * a full observation when the app or window changed or the diff would not be
 * meaningfully cheaper.
 */
/**
 * True when two snapshots show the same window in the same state: same app, window, modal,
 * focus and nodes. Used to tell whether an action that reported success had any effect.
 */
export function sameObservation(a: Snapshot, b: Snapshot): boolean {
  if (a.snapshotId === -1 || b.snapshotId === -1) return false;
  if (a.app.pid !== b.app.pid || (a.window?.title ?? null) !== (b.window?.title ?? null)) return false;
  if ((a.window?.modal ?? false) !== (b.window?.modal ?? false) || a.focusedId !== b.focusedId) return false;
  if (a.nodes.length !== b.nodes.length) return false;
  const before = new Map(a.nodes.map((n) => [n.id, n]));
  return b.nodes.every((n) => {
    const old = before.get(n.id);
    return old !== undefined && sameNode(old, n);
  });
}

export function diffObservation(prev: Snapshot | null, next: Snapshot, opts: ObservationOptions & { prevShown?: Set<number> }): DiffResult {
  const sameSurface =
    prev &&
    prev.app.pid === next.app.pid &&
    (prev.window?.title ?? null) === (next.window?.title ?? null) &&
    (prev.window?.modal ?? false) === (next.window?.modal ?? false);
  if (!prev || !sameSurface) {
    const full = compactObservation(next, opts);
    return { text: `Now: ${full.text}`, tokens: full.tokens + 1, full: true, changed: next.nodes.length, shown: full.shown };
  }
  const before = new Map(prev.nodes.map((n) => [n.id, n]));
  const after = new Map(next.nodes.map((n) => [n.id, n]));
  const prevShown = opts.prevShown ?? new Set(before.keys());
  const added: AXNode[] = [];
  const changed: AXNode[] = [];
  const removed: number[] = [];
  for (const node of next.nodes) {
    const old = before.get(node.id);
    if (!old || !prevShown.has(node.id)) added.push(node);
    else if (!sameNode(old, node)) changed.push(node);
  }
  for (const id of before.keys()) if (!after.has(id) && prevShown.has(id)) removed.push(id);

  const count = added.length + changed.length + removed.length;
  const fmt = (n: AXNode) =>
    formatNode(n, { isDefault: n.id === next.window?.defaultButton, isCancel: n.id === next.window?.cancelButton });
  const lines: string[] = [];
  for (const n of added) lines.push(`+ ${fmt(n)}`);
  for (const n of changed) lines.push(`~ ${fmt(n)}`);
  if (removed.length) lines.push(`- gone: ${removed.map((id) => `#${id}`).join(' ')}`);
  if (prev.focusedId !== next.focusedId) lines.push(`focus #${next.focusedId ?? 'none'}`);
  if (!lines.length) lines.push('(no visible change)');
  const text = lines.join('\n');
  const tokens = estimateTokens(text);

  const fullCost = compactObservation(next, opts);
  if (tokens > Math.min(opts.maxTokens, fullCost.tokens * 0.8)) {
    return { text: `Now: ${fullCost.text}`, tokens: fullCost.tokens + 1, full: true, changed: count, shown: fullCost.shown };
  }
  const shown = new Set(prevShown);
  for (const id of removed) shown.delete(id);
  for (const n of added) shown.add(n.id);
  return { text, tokens, full: false, changed: count, shown };
}

/** Results of `find`, formatted like observation lines. */
export function formatFindResults(query: string, nodes: AXNode[]): string {
  if (!nodes.length) return `find ${q(query)}: no matches`;
  return [`find ${q(query)}:`, ...nodes.map((n) => `  ${formatNode(n)}`)].join('\n');
}
