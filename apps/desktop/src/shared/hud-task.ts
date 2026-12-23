/**
 * When the HUD may leave a working state (pure, so it can be tested without
 * Electron). Heard words show "thinking" before core has made a task of them;
 * core may drop them (a lone "stop", a stray word), and then nothing else
 * would ever take that pill away.
 */

import type { HudMode } from './ipc.ts';

/** States shown for words or a task that core has not (yet) confirmed. */
const UNCONFIRMED: readonly HudMode[] = ['listening', 'transcribing', 'thinking', 'acting', 'paused'];

/** A task core has named. The empty id stands for a command still being spoken. */
export function isRealTask(taskId: string | null | undefined): boolean {
  return !!taskId;
}

/** Core says nothing is running: should the HUD go away? `starting`: a task was just sent to core. */
export function idleCloses(mode: HudMode, taskId: string | null | undefined, starting: boolean): boolean {
  return !starting && !isRealTask(taskId) && UNCONFIRMED.includes(mode);
}

/**
 * What Stop does. `task`: tell core, and close out if it does not answer.
 * `close`: no task exists, so just take the HUD away. `none`: nothing to stop.
 */
export function stopEffect(mode: HudMode, taskId: string | null | undefined): 'task' | 'close' | 'none' {
  if (isRealTask(taskId)) return 'task';
  return mode === 'hidden' || mode === 'entry' || mode === 'update' ? 'none' : 'close';
}
