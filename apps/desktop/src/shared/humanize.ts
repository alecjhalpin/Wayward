/**
 * Plain words for the action DSL (PLAN §5.4), for the HUD and VoiceOver:
 * `set #17 "Q4 report"` → Filling in “Q4 report”.
 *
 * `label` is what the element is called when core knows it (the overlay
 * cursor label or the step detail), so `press #42` can read “Clicking Send”.
 */

import { formatCombo } from './hotkeys.ts';
import { t } from './i18n.ts';

const KNOWN_APPS: Record<string, string> = {
  'com.apple.mail': 'Mail',
  'com.apple.notes': 'Notes',
  'com.apple.safari': 'Safari',
  'com.google.chrome': 'Chrome',
  'company.thebrowser.browser': 'Arc',
  'org.mozilla.firefox': 'Firefox',
  'com.tinyspeck.slackmacgap': 'Slack',
  'com.apple.finder': 'Finder',
  'com.apple.mobilesms': 'Messages',
  'com.apple.ical': 'Calendar',
  'com.apple.reminders': 'Reminders',
  'com.apple.textedit': 'TextEdit',
  'com.apple.systempreferences': 'System Settings',
  'com.apple.music': 'Music',
  'com.spotify.client': 'Spotify',
  'com.microsoft.vscode': 'VS Code',
  'com.apple.preview': 'Preview',
  'com.apple.photos': 'Photos',
  'com.apple.iwork.pages': 'Pages',
  'com.apple.iwork.numbers': 'Numbers',
  'com.apple.iwork.keynote': 'Keynote',
  'com.apple.terminal': 'Terminal',
  'com.microsoft.outlook': 'Outlook',
  'com.microsoft.word': 'Word',
  'com.microsoft.excel': 'Excel',
  'com.figma.desktop': 'Figma',
  'notion.id': 'Notion',
  'com.linear': 'Linear',
  'us.zoom.xos': 'Zoom',
  'com.apple.facetime': 'FaceTime',
  'com.apple.maps': 'Maps',
};

export function appNameFromBundleId(bundleId: string): string {
  const known = KNOWN_APPS[bundleId.toLowerCase()];
  if (known) return known;
  const last = bundleId.split('.').pop() ?? bundleId;
  return last.charAt(0).toUpperCase() + last.slice(1);
}

/** Split a DSL line into words, keeping quoted strings whole (unquoted). */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]!);
  return out;
}

function q(text: string, max = 48): string {
  const clipped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return `“${clipped}”`;
}

function host(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === 'mailto:') return t('an email to {0}', u.pathname);
    return u.hostname.replace(/^www\./, '') || url;
  } catch {
    return url;
  }
}

function target(ref: string | undefined, label: string | undefined, fallback: string): string {
  if (label) return q(label, 40);
  if (ref && !ref.startsWith('#')) return q(ref, 40);
  return fallback;
}

export function humanizeAction(line: string, label?: string): string {
  const words = tokenize(line.trim());
  const verb = (words[0] ?? '').toLowerCase();
  const a = words[1];
  const b = words[2];
  switch (verb) {
    case 'press':
      return label || (a && !a.startsWith('#')) ? t('Clicking {0}', target(a, label, '')) : t('Clicking a button');
    case 'click':
      if (a && /^-?\d+,-?\d+$/.test(a)) return label ? t('Clicking {0}', q(label, 40)) : t('Clicking on the screen');
      return label || (a && !a.startsWith('#')) ? t('Clicking {0}', target(a, label, '')) : t('Clicking on the screen');
    case 'set':
      if (b === undefined) return t('Filling in a field');
      return label ? t('Filling in {0} in {1}', q(b), label) : t('Filling in {0}', q(b));
    case 'type':
      return a !== undefined ? t('Typing {0}', q(a)) : t('Typing');
    case 'key':
      return a ? t('Pressing {0}', formatCombo(a)) : t('Pressing a key');
    case 'menu':
      return a ? t('Choosing {0}', a.replace(/\s*>\s*/g, ' › ')) : t('Choosing a menu item');
    case 'select':
      return label ? t('Selecting text in {0}', q(label, 30)) : t('Selecting text');
    case 'context':
      return label || (a && !a.startsWith('#')) ? t('Opening the menu for {0}', target(a, label, '')) : t('Opening the menu for an item');
    case 'scroll': {
      const dir = words.find((w) => /^(up|down|left|right)$/i.test(w));
      switch (dir?.toLowerCase()) {
        case 'up':
          return t('Scrolling up');
        case 'down':
          return t('Scrolling down');
        case 'left':
          return t('Scrolling left');
        case 'right':
          return t('Scrolling right');
        default:
          return t('Scrolling');
      }
    }
    case 'drag':
      return t('Dragging an item');
    case 'find':
      return a ? t('Looking for {0}', q(a, 40)) : t('Looking around');
    case 'open_app':
      return a ? t('Opening {0}', appNameFromBundleId(a)) : t('Opening an app');
    case 'open_url':
      return a ? t('Opening {0}', host(a)) : t('Opening a link');
    case 'script':
      return a ? t('Running {0}', a.replace(/[._]/g, ' ')) : t('Running a script');
    case 'shortcut':
      return a ? t('Running the shortcut {0}', q(a, 32)) : t('Running a shortcut');
    case 'wait':
      return t('Waiting for the screen to settle');
    case 'ask':
      return a ? a : t('Asking you something');
    case 'done':
      return a ? a : t('Finished');
    case 'observe':
    case 'look':
      return t('Looking at the screen');
    default:
      return line.length > 60 ? `${line.slice(0, 59)}…` : line;
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return t('{0} min {1} s', m, s);
}
