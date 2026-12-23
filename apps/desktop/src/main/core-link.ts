/**
 * The app's view of kelpie-core: the real utility process (core-host.ts) or
 * the scripted stand-in (mock-core.ts). Both speak the CoreCommand/CoreEvent
 * contract from @kelpie/protocol.
 */

import type { CoreCommand, CoreEvent } from '@kelpie/protocol';

import type { CoreLinkState } from '../shared/ipc.ts';

export interface CoreLinkStatus {
  state: CoreLinkState;
  detail?: string;
  attempt: number;
  nextRetryAt?: number;
}

export interface CoreLink {
  readonly mock: boolean;
  start(): void;
  send(cmd: CoreCommand): void;
  /** Ask core to shut down; resolves when it exited or after the timeout. */
  stop(timeoutMs?: number): Promise<void>;
  restart(): void;
  onEvent(listener: (event: CoreEvent) => void): void;
  onStatus(listener: (status: CoreLinkStatus) => void): void;
  status(): CoreLinkStatus;
}
