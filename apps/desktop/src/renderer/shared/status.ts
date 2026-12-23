// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/** Human wording for core status, shared by Settings and Onboarding. */

import type { AutonomyLevel, CoreStatus } from '@wayward/protocol';

import type { AppState } from '../../shared/ipc.ts';
import { isWindows } from '../../shared/platform.ts';
import type { Tone } from './controls.ts';
import { m, t } from '../../shared/i18n.ts';

export function driverStatus(s: CoreStatus | null, state: AppState): { text: string; tone: Tone; detail: string } {
  if (state.core.state === 'missing') return { text: t('Engine not built'), tone: 'bad', detail: t('Build wayward-core first (npm run build:app).') };
  if (!s) return { text: t('Waiting for engine'), tone: 'busy', detail: '' };
  switch (s.driver) {
    case 'connected':
      return { text: t('Connected'), tone: 'ok', detail: t('WaywardDriver is running.') };
    case 'connecting':
      return { text: t('Connecting…'), tone: 'busy', detail: '' };
    case 'not_registered':
      return { text: t('Not set up'), tone: 'warn', detail: t('WaywardDriver needs to be registered as a login item.') };
    case 'missing':
      return { text: t('Not installed'), tone: 'bad', detail: t('WaywardDriver isn’t in this build.') };
    case 'error':
      return { text: t('Error'), tone: 'bad', detail: s.driverDetail ?? '' };
    default:
      return { text: s.driver, tone: 'idle', detail: '' };
  }
}

export function grantStatus(granted: boolean | undefined): { text: string; tone: Tone } {
  if (granted === undefined) return { text: t('Unknown'), tone: 'idle' };
  return granted ? { text: t('Allowed'), tone: 'ok' } : { text: t('Not allowed'), tone: 'warn' };
}

export function micStatus(m: AppState['microphone']): { text: string; tone: Tone } {
  switch (m) {
    case 'granted':
      return { text: t('Allowed'), tone: 'ok' };
    case 'denied':
      return { text: t('Denied'), tone: 'bad' };
    case 'restricted':
      return { text: t('Restricted'), tone: 'bad' };
    case 'not-determined':
      return { text: t('Not asked yet'), tone: 'idle' };
    default:
      return { text: t('Unknown'), tone: 'idle' };
  }
}

export function modelTone(state: string): { text: string; tone: Tone } {
  switch (state) {
    case 'warm':
      return { text: t('Ready'), tone: 'ok' };
    case 'cold':
      return { text: t('Ready (unloaded)'), tone: 'ok' };
    case 'loading':
      return { text: t('Loading'), tone: 'busy' };
    case 'downloading':
      return { text: t('Downloading'), tone: 'busy' };
    case 'absent':
      return { text: t('Not downloaded'), tone: 'idle' };
    case 'error':
      return { text: t('Error'), tone: 'bad' };
    default:
      return { text: state, tone: 'idle' };
  }
}

export const ROLE_NAMES: Record<string, string> = {
  stt: m('Speech recognition'),
  vad: m('Voice detection'),
  pilot: m('Pilot (plans and acts)'),
  grounder: m('Grounder (finds things on screen)'),
  thinker: m('Thinker (hard problems)'),
  tts: m('Speech'),
};

export function coreStatusText(state: AppState): { text: string; tone: Tone } {
  switch (state.core.state) {
    case 'up':
      return { text: t('Running'), tone: 'ok' };
    case 'mock':
      return { text: t('Demo mode'), tone: 'warn' };
    case 'starting':
      return { text: t('Starting…'), tone: 'busy' };
    case 'restarting':
      return { text: t('Restarting…'), tone: 'busy' };
    case 'failed':
      return { text: t('Crashed'), tone: 'bad' };
    case 'missing':
      return { text: t('Not built'), tone: 'bad' };
    default:
      return { text: state.core.state, tone: 'idle' };
  }
}

/** Where Wayward's own update stands, for Settings. */
export function updateStatus(u: AppState['update'], now = Date.now()): { text: string; tone: Tone; detail: string } {
  const ago = (at: number | null): string => {
    if (!at) return '';
    const min = Math.round((now - at) / 60_000);
    if (min < 1) return t('just now');
    if (min < 60) return t('{0} min ago', min);
    const hours = Math.round(min / 60);
    if (hours < 24) return t('{0} h ago', hours);
    return t('{0} d ago', Math.round(hours / 24));
  };
  switch (u.state) {
    case 'unsupported':
      return {
        text: t('Off'),
        tone: 'idle',
        detail:
          u.unsupported === 'not-installed'
            ? isWindows()
              ? t('This copy wasn’t installed with the Wayward installer, so it can’t update itself. Install Wayward with Wayward-Setup to get updates.')
              : t('Move Wayward to the Applications folder to get updates.')
            : u.unsupported === 'unsigned'
              ? t('This build isn’t signed with Wayward’s Developer ID, so it can’t update itself.')
              : u.unsupported === 'dev'
                ? t('Development builds don’t update themselves.')
                : t('Updates are only available on macOS and Windows.'),
      };
    case 'checking':
      return { text: t('Checking…'), tone: 'busy', detail: '' };
    case 'downloading':
      return { text: u.percent ? t('Downloading {0}%', u.percent) : t('Downloading…'), tone: 'busy', detail: t('Wayward {0} downloads in the background.', u.version ?? '') };
    case 'ready':
      return { text: `${u.version} ready`, tone: 'ok', detail: u.installQueued ? t('Wayward restarts to install it when the current task ends.') : t('Restart to install it now, or it installs the next time Wayward quits.') };
    case 'error':
      return { text: t('Failed'), tone: 'warn', detail: u.error ?? t('The last update check failed.') };
    default:
      return { text: t('Up to date'), tone: 'ok', detail: u.lastCheckedAt ? t('Checked {0}.', ago(u.lastCheckedAt)) : u.automatic ? t('Wayward checks shortly after it starts.') : t('Automatic checks are off.') };
  }
}

// ── Autonomy, in the same words in Settings and Onboarding ──────────────────

export function AUTONOMY_OPTIONS(): { value: AutonomyLevel; label: string; hint: string; badge?: string }[] {
  return [
    { value: 'ask', label: t('Ask first'), hint: t('Gets on with ordinary steps. Waits for your OK before anything you may want back.') },
    { value: 'auto', label: t('Auto'), badge: t('Recommended'), hint: t('Gets on with ordinary steps, gives you 3 seconds to stop changes, and waits for your OK on what can’t be undone.') },
    { value: 'full', label: t('Full'), hint: t('Never asks. Everything it does goes in the activity log.') },
  ];
}

/**
 * What each level does, as the safety classifier decides it (core's
 * safety/classify.ts `decide`): local steps always go ahead, notable ones ask
 * (with a countdown under Auto), irreversible ones wait, the floor is never.
 */
export function AUTONOMY_ROWS(): { what: string; ask: string; auto: string; full: string }[] {
  return [
    { what: t('Type, click or open something'), ask: t('Goes ahead'), auto: t('Goes ahead'), full: t('Goes ahead') },
    { what: t('Change something you may want back, like moving files to the Trash'), ask: t('Asks and waits'), auto: t('Asks, then goes ahead after 3 s'), full: t('Goes ahead') },
    { what: t('Send, delete, pay or anything else that can’t be undone'), ask: t('Asks and waits'), auto: t('Asks and waits'), full: t('Goes ahead') },
    { what: isWindows() ? t('Touch passwords, Credential Manager or security settings') : t('Touch passwords, Keychain or security settings'), ask: t('Never'), auto: t('Never'), full: t('Never') },
  ];
}
