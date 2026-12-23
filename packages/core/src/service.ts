// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * wayward-core as an Electron utility process. Wayward.app's main process forks
 * this (bundled to dist/core.js) and exchanges CoreCommand / CoreEvent over
 * process.parentPort.
 */

import type { CoreCommand, CoreEvent } from '@wayward/protocol';
import { Wayward } from './wayward.ts';

interface ParentPort {
  on(event: 'message', listener: (e: { data: CoreCommand }) => void): void;
  postMessage(message: CoreEvent): void;
}

const port = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!port) {
  console.error('wayward-core service must run as an Electron utility process; use `wayward` (cli.ts) from a terminal');
  process.exit(2);
}

let wayward: Wayward | null = null;
const queue: CoreCommand[] = [];

const post = (event: CoreEvent) => {
  try {
    port.postMessage(event);
  } catch {
    // main went away
  }
};

port.on('message', ({ data }) => {
  if (data.type === 'init') {
    if (wayward) return;
    if (data.resourcesDir) {
      process.env.WAYWARD_VAD_PATH ??= `${data.resourcesDir}/voice/silero_vad.onnx`;
    }
    wayward = new Wayward({
      dataDir: data.dataDir,
      resourcesDir: data.resourcesDir,
      bridgePath: data.bridgePath,
      appVersion: data.appVersion,
      emit: post,
      prewarm: true,
    });
    wayward
      .init()
      .then(() => {
        for (const cmd of queue.splice(0)) void wayward!.handle(cmd);
      })
      .catch((error) => post({ type: 'log', level: 'error', message: `core init failed: ${(error as Error).stack ?? error}` }));
    return;
  }
  if (!wayward) {
    queue.push(data);
    return;
  }
  if (data.type === 'shutdown') {
    void wayward.shutdown().finally(() => process.exit(0));
    return;
  }
  void wayward.handle(data);
});

const bail = (error: unknown) => post({ type: 'log', level: 'error', message: `core: ${(error as Error)?.stack ?? error}` });
process.on('uncaughtException', bail);
process.on('unhandledRejection', bail);
process.on('SIGTERM', () => void wayward?.shutdown().finally(() => process.exit(0)));
