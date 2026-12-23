// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The onboarding practice run (PLAN §5.12): the step shows a line to say, and
 * nothing runs until Wayward hears it (or it is typed in the task box). Core
 * holds spoken commands meanwhile (`voice.hold`), so speech that isn't the
 * practice line runs nothing; the step asks again. The deny list and autonomy
 * come after this step, so an arbitrary request must not run here.
 *
 * Pure: shared by the controller (main) and the onboarding renderer, and tested.
 * On Windows the practice app is Notepad (docs/research/windows-port.md §2.3).
 */

import { t, uiLanguage } from './i18n.ts';
import { isWindows } from './platform.ts';

/** The practice app's name as shown and said. */
export const PRACTICE_APP = isWindows() ? 'Notepad' : 'TextEdit';

/**
 * What the pilot is asked to do: TextEdit opens a file picker unless told to start a new document;
 * Notepad reopens the last session's tabs, so it is told to open a new tab.
 */
export const PRACTICE_TASK = isWindows() ? 'Open Notepad, open a new tab and type: hello from Wayward' : 'Open TextEdit, start a new document and type: hello from Wayward';

/** What the user says (after the wake word): short and natural. */
export const PRACTICE_LINE = `open ${PRACTICE_APP} and type hello from Wayward`;

/** The line as shown, in the app's language: with the name when always-listening is on ("Wayward, open TextEdit…"), else on its own. */
export function practicePhrase(wakeWord: string | null | undefined): string {
  const line = t('open {0} and type hello from Wayward', PRACTICE_APP);
  const name = wakeWord?.trim();
  return name ? `${name}, ${line}` : line.charAt(0).toUpperCase() + line.slice(1);
}

export type PracticeMatch = 'match' | 'other' | 'empty';

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

// Speech recognition writes TextEdit many ways: "TextEdit", "text edit", "text editor", "text it".
const TEXTEDIT = /\btext ?(edit|edits|editor|ed it|it)\b/;
// And Notepad: "Notepad", "note pad", "notepads", "no pad", "not pad".
const NOTEPAD = /\b(note|no|not|notes) ?pads?\b/;
const HELLO = /\b(hello|hallo|hullo|helo|hi)\b/;
const TYPE = /\b(type|typed|types|typing|write|writes|writing|put|enter)\b/;
const OPEN = /\b(open|opens|launch|start|new)\b/;

/**
 * Is this (spoken or typed) the practice line? Loose on purpose: recognition
 * mishears app names, and the point is the interaction, not the wording. It
 * must be about TextEdit (and opening it, or typing hello), or open something
 * and type hello in it.
 */
export function matchPractice(text: string): PracticeMatch {
  const ws = words(text);
  if (!ws.length) return 'empty';
  const s = ws.join(' ');
  const textEdit = (isWindows() ? NOTEPAD : TEXTEDIT).test(s);
  const hello = HELLO.test(s);
  const type = TYPE.test(s);
  const open = OPEN.test(s);
  if (textEdit && (open || hello || type)) return 'match';
  // In another language "open" and "type" are other words; the app's name is enough.
  if (textEdit && uiLanguage().lang !== 'en') return 'match';
  if (open && type && hello) return 'match';
  return 'other';
}

export interface PracticeView {
  /** waiting: listening for the line; running: the practice task is going. */
  phase: 'waiting' | 'running';
  /** Wayward is taking down a command right now (it heard its name or the talk shortcut). */
  addressed: boolean;
  /** The command so far, while addressed. */
  partial: string;
  /** The last thing heard (or typed) that wasn't the practice line. */
  retry: string | null;
  /** How the last practice run ended. */
  result: 'ok' | 'failed' | null;
  /** The mic right now: always listening, open for one command, or off. */
  mic: 'off' | 'ambient' | 'session';
}

const INITIAL: PracticeView = { phase: 'waiting', addressed: false, partial: '', retry: null, result: null, mic: 'off' };

/** The practice step's state, kept by the controller while the step is on screen. */
export class PracticeFlow {
  active = false;
  view: PracticeView = { ...INITIAL };

  /** The step came on screen: start listening for the line. A finished run stays finished. */
  begin(): void {
    if (this.active) return;
    this.active = true;
    this.view = { ...INITIAL, result: this.view.result };
  }

  /** The step left the screen (or the window closed). A running task carries on, untracked. */
  end(): void {
    this.active = false;
    this.view = { ...INITIAL, result: this.view.result };
  }

  /** Listening for the line (not running it). */
  get waiting(): boolean {
    return this.active && this.view.phase === 'waiting';
  }

  listening(addressed: boolean, mic: PracticeView['mic']): void {
    this.view = { ...this.view, addressed, mic, partial: addressed ? this.view.partial : '' };
  }

  partial(text: string): void {
    if (this.active && this.view.addressed) this.view = { ...this.view, partial: text };
  }

  /** Something was said or typed while waiting: the task to run, or null (and the step asks again). */
  heard(text: string): string | null {
    if (!this.waiting) return null;
    const m = matchPractice(text);
    if (m === 'match') {
      this.view = { ...this.view, phase: 'running', addressed: false, partial: '', retry: null, result: null };
      return PRACTICE_TASK;
    }
    this.view = { ...this.view, addressed: false, partial: '', retry: m === 'other' ? text.trim() : this.view.retry };
    return null;
  }

  /** A task ended. True when it was the practice run (the view changed). */
  finished(ok: boolean): boolean {
    if (!this.active || this.view.phase !== 'running') return false;
    this.view = { ...this.view, phase: 'waiting', addressed: false, partial: '', result: ok ? 'ok' : 'failed' };
    return true;
  }
}
