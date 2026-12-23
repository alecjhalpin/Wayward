// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * With VoiceOver running, ⌃⌥ shortcuts go to VoiceOver, not Wayward. Settings
 * and onboarding show this notice then, with one button that moves every
 * Wayward shortcut to ⌃⇧.
 */

import { clashesWithVoiceOver, voiceOverSafe } from '../../shared/hotkeys.ts';
import type { AppState } from '../../shared/ipc.ts';
import { h, wayward } from './bridge.ts';

export function voiceOverShortcutNotice(st: AppState): HTMLElement | null {
  if (!st.screenReader) return null;
  const s = st.settings;
  const settings = { pushToTalk: s.pushToTalk, stopHotkey: s.stopHotkey, approveHotkey: s.approveHotkey };
  const clashing = Object.values(settings).some(clashesWithVoiceOver) || clashesWithVoiceOver(st.prefs.entryHotkey);
  if (!clashing) return null;
  const fix = (): void => {
    const patch = Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, voiceOverSafe(v)]));
    wayward.send({ type: 'settings.set', patch });
    wayward.send({ type: 'prefs.set', patch: { entryHotkey: voiceOverSafe(st.prefs.entryHotkey) } });
  };
  return h(
    'div.box',
    null,
    h(
      'div.row',
      null,
      h('div.row-text', null, h('div.label', null, 'VoiceOver uses Control-Option'), h('div.hint', null, 'Shortcuts with Control and Option go to VoiceOver, so Wayward never gets them. Use Control-Shift instead.')),
      h('div.actions', null, h('button.btn', { type: 'button', onclick: fix }, 'Use Control-Shift')),
    ),
  );
}
