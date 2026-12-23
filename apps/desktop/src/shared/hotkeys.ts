// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Hotkey combos as Wayward stores them ("ctrl+alt+space"), shared by the main
 * process (Electron accelerators) and the renderers (recorder, labels).
 *
 * The driver registers push-to-talk and stop with Carbon, which on macOS 15+
 * rejects combos whose only modifiers are Option and/or Shift, so validation
 * refuses those here too.
 *
 * On Windows the same stored combos show as "Ctrl+Alt+Space" rather than
 * glyphs, `cmd` is the Windows key (Electron's "Super"), and the reserved list
 * is Windows'. Everything else is shared.
 */

import { isWindows } from './platform.ts';
import { m, t } from './i18n.ts';

export type Modifier = 'ctrl' | 'alt' | 'shift' | 'cmd';

export interface Combo {
  mods: Modifier[];
  key: string;
}

const MOD_ORDER: Modifier[] = ['ctrl', 'alt', 'shift', 'cmd'];
const MOD_ALIASES: Record<string, Modifier> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  opt: 'alt',
  option: 'alt',
  shift: 'shift',
  cmd: 'cmd',
  command: 'cmd',
  meta: 'cmd',
  super: 'cmd',
};
const MOD_GLYPH: Record<Modifier, string> = { ctrl: '⌃', alt: '⌥', shift: '⇧', cmd: '⌘' };
const MOD_ACCEL: Record<Modifier, string> = { ctrl: 'Control', alt: 'Alt', shift: 'Shift', cmd: 'Command' };
/** Windows: words, not glyphs; `cmd` is the Windows key. */
const MOD_WORD_WIN: Record<Modifier, string> = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', cmd: 'Win' };
const MOD_ACCEL_WIN: Record<Modifier, string> = { ctrl: 'Control', alt: 'Alt', shift: 'Shift', cmd: 'Super' };

const KEY_ALIASES: Record<string, string> = {
  enter: 'return',
  esc: 'escape',
  backspace: 'delete',
  del: 'forwarddelete',
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
  spacebar: 'space',
};

const KEY_GLYPH: Record<string, string> = {
  space: 'Space',
  return: '↩',
  escape: '⎋',
  delete: '⌫',
  forwarddelete: '⌦',
  tab: '⇥',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  home: '↖',
  end: '↘',
  pageup: '⇞',
  pagedown: '⇟',
};

const KEY_ACCEL: Record<string, string> = {
  space: 'Space',
  return: 'Return',
  escape: 'Escape',
  delete: 'Backspace',
  forwarddelete: 'Delete',
  tab: 'Tab',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
};

const KEY_WORD_WIN: Record<string, string> = {
  space: 'Space',
  return: 'Enter',
  escape: 'Esc',
  delete: 'Backspace',
  forwarddelete: 'Delete',
  tab: 'Tab',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PgUp',
  pagedown: 'PgDn',
};

/** Spoken names for VoiceOver ("Control Option Space"). */
const MOD_SPOKEN: Record<Modifier, string> = { ctrl: 'Control', alt: 'Option', shift: 'Shift', cmd: 'Command' };
const MOD_SPOKEN_WIN: Record<Modifier, string> = { ctrl: 'Control', alt: 'Alt', shift: 'Shift', cmd: 'Windows' };

export function parseCombo(text: string): Combo | null {
  const parts = text
    .toLowerCase()
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const mods = new Set<Modifier>();
  let key = '';
  for (const part of parts) {
    const mod = MOD_ALIASES[part];
    if (mod) mods.add(mod);
    else key = KEY_ALIASES[part] ?? part;
  }
  if (!key) return null;
  return { mods: MOD_ORDER.filter((m) => mods.has(m)), key };
}

export function serializeCombo(combo: Combo): string {
  return [...MOD_ORDER.filter((m) => combo.mods.includes(m)), combo.key].join('+');
}

/** "⌃⌥Space" (Windows: "Ctrl+Alt+Space") */
export function formatCombo(text: string): string {
  const combo = parseCombo(text);
  if (!combo) return text;
  if (isWindows()) {
    const word = KEY_WORD_WIN[combo.key] ?? (combo.key.length === 1 ? combo.key.toUpperCase() : capitalize(combo.key));
    // Windows writes the Windows key first ("Win+Shift+S").
    const mods = [...combo.mods.filter((m) => m === 'cmd'), ...combo.mods.filter((m) => m !== 'cmd')];
    return [...mods.map((m) => MOD_WORD_WIN[m]), word].join('+');
  }
  const key = KEY_GLYPH[combo.key] ?? (combo.key.length === 1 ? combo.key.toUpperCase() : capitalize(combo.key));
  return combo.mods.map((m) => MOD_GLYPH[m]).join('') + key;
}

/** "Control Option Space", for aria-labels. */
export function speakCombo(text: string): string {
  const combo = parseCombo(text);
  if (!combo) return text;
  const key = combo.key.length === 1 ? combo.key.toUpperCase() : capitalize(combo.key);
  const spoken = isWindows() ? MOD_SPOKEN_WIN : MOD_SPOKEN;
  return [...combo.mods.map((m) => spoken[m]), key].join(' ');
}

/** Electron accelerator ("Control+Alt+Space"). */
export function toAccelerator(text: string): string | null {
  const combo = parseCombo(text);
  if (!combo) return null;
  const key = KEY_ACCEL[combo.key] ?? (combo.key.length === 1 ? combo.key.toUpperCase() : capitalize(combo.key));
  const accel = isWindows() ? MOD_ACCEL_WIN : MOD_ACCEL;
  return [...combo.mods.map((m) => accel[m]), key].join('+');
}

const RESERVED: Record<string, string> = {
  'cmd+space': m('Spotlight uses ⌘Space.'),
  'ctrl+space': m('macOS uses ⌃Space to switch input sources.'),
  'cmd+tab': m('macOS uses ⌘Tab to switch apps.'),
  'cmd+q': m('⌘Q quits the frontmost app.'),
  'cmd+w': m('⌘W closes windows.'),
  'cmd+c': m('⌘C is Copy.'),
  'cmd+v': m('⌘V is Paste.'),
  'cmd+x': m('⌘X is Cut.'),
  'cmd+z': m('⌘Z is Undo.'),
  'cmd+a': m('⌘A is Select All.'),
  'cmd+shift+3': m('macOS uses this for screenshots.'),
  'cmd+shift+4': m('macOS uses this for screenshots.'),
  'cmd+shift+5': m('macOS uses this for screenshots.'),
  'cmd+alt+escape': m('macOS uses this for Force Quit.'),
};

const RESERVED_WIN: Record<string, string> = {
  'ctrl+escape': m('Windows uses Ctrl+Esc to open Start.'),
  'ctrl+shift+escape': m('Windows uses Ctrl+Shift+Esc for Task Manager.'),
  'ctrl+alt+delete': m('Windows reserves Ctrl+Alt+Delete.'),
  'ctrl+alt+forwarddelete': m('Windows reserves Ctrl+Alt+Delete.'),
  'ctrl+c': m('Ctrl+C is Copy.'),
  'ctrl+v': m('Ctrl+V is Paste.'),
  'ctrl+x': m('Ctrl+X is Cut.'),
  'ctrl+z': m('Ctrl+Z is Undo.'),
  'ctrl+y': m('Ctrl+Y is Redo.'),
  'ctrl+a': m('Ctrl+A is Select All.'),
  'ctrl+s': m('Ctrl+S is Save.'),
  'ctrl+w': m('Ctrl+W closes windows and tabs.'),
  'cmd+l': m('Windows uses Win+L to lock the PC.'),
  'cmd+d': m('Windows uses Win+D to show the desktop.'),
  'cmd+e': m('Windows uses Win+E to open File Explorer.'),
  'cmd+r': m('Windows uses Win+R for Run.'),
  'cmd+tab': m('Windows uses Win+Tab for Task View.'),
  'cmd+space': m('Windows uses Win+Space to switch keyboard layouts.'),
  'cmd+shift+s': m('Windows uses Win+Shift+S for screenshots.'),
};

/** Windows: global shortcuts need Ctrl or the Windows key, so they can't fire while you type. */
function validateComboWindows(combo: Combo): string | null {
  if (combo.mods.length === 0) return t('Add Ctrl so the shortcut can’t fire while you type.');
  if (!combo.mods.includes('ctrl') && !combo.mods.includes('cmd')) return t('Add Ctrl so the shortcut can’t fire while you type.');
  if (MOD_ALIASES[combo.key]) return t('Finish with a key that isn’t a modifier.');
  const reserved = RESERVED_WIN[serializeCombo(combo)];
  return reserved ? t(reserved) : null;
}

/** null when usable, else a short reason. */
export function validateCombo(text: string): string | null {
  const combo = parseCombo(text);
  if (combo && isWindows()) return validateComboWindows(combo);
  if (!combo && isWindows()) return t('Press a key together with Ctrl.');
  if (!combo) return t('Press a key together with ⌃ or ⌘.');
  if (combo.mods.length === 0) return t('Add ⌃ or ⌘ so the shortcut can’t fire while you type.');
  if (!combo.mods.includes('ctrl') && !combo.mods.includes('cmd')) {
    return t('macOS doesn’t allow Option- or Shift-only global shortcuts. Add ⌃ or ⌘.');
  }
  if (MOD_ALIASES[combo.key]) return t('Finish with a key that isn’t a modifier.');
  const reserved = RESERVED[serializeCombo(combo)];
  if (reserved) return t(reserved);
  return null;
}

/** Map KeyboardEvent.code (layout-independent) to a combo key name. */
export function keyFromCode(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|20)$/.test(code)) return code.toLowerCase();
  const map: Record<string, string> = {
    Space: 'space',
    Enter: 'return',
    NumpadEnter: 'return',
    Escape: 'escape',
    Backspace: 'delete',
    Delete: 'forwarddelete',
    Tab: 'tab',
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
    Home: 'home',
    End: 'end',
    PageUp: 'pageup',
    PageDown: 'pagedown',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backquote: '`',
  };
  return map[code] ?? null;
}

export function comboFromEvent(e: { code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): string | null {
  const key = keyFromCode(e.code);
  if (!key) return null;
  const mods: Modifier[] = [];
  if (e.ctrlKey) mods.push('ctrl');
  if (e.altKey) mods.push('alt');
  if (e.shiftKey) mods.push('shift');
  if (e.metaKey) mods.push('cmd');
  return serializeCombo({ mods, key });
}

/** Live modifier glyphs while recording ("⌃⌥…"; Windows: "Ctrl+Alt+…"). */
export function modifierGlyphs(e: { ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): string {
  if (isWindows()) {
    const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Win'].filter(Boolean);
    return mods.length ? `${mods.join('+')}+` : '';
  }
  return (e.ctrlKey ? '⌃' : '') + (e.altKey ? '⌥' : '') + (e.shiftKey ? '⇧' : '') + (e.metaKey ? '⌘' : '');
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * VoiceOver takes every ⌃⌥ combo (its "VO" keys), so a Wayward shortcut with
 * both never reaches Wayward while it runs: ⌃⌥K opens VoiceOver's keyboard
 * help instead of the task box. Windows screen readers use Insert or Caps
 * Lock, so Ctrl+Alt is fine there.
 */
export function clashesWithVoiceOver(text: string): boolean {
  if (isWindows()) return false;
  const combo = parseCombo(text);
  return !!combo && combo.mods.includes('ctrl') && combo.mods.includes('alt');
}

/** The same shortcut with ⌃⇧ in place of ⌃⌥ ("ctrl+alt+k" → "ctrl+shift+k"). */
export function voiceOverSafe(text: string): string {
  const combo = parseCombo(text);
  if (!combo || !clashesWithVoiceOver(text)) return text;
  const mods = combo.mods.filter((m) => m !== 'alt');
  if (!mods.includes('shift')) mods.push('shift');
  return serializeCombo({ mods, key: combo.key });
}
