/**
 * kelpie-core as an Electron utility process. Kelpie.app's main process forks
 * this (bundled to dist/core.js) and exchanges CoreCommand / CoreEvent over
 * process.parentPort.
 */

import type { CoreCommand, CoreEvent } from '@kelpie/protocol';
import { Kelpie } from './kelpie.ts';

interface ParentPort {
  on(event: 'message', listener: (e: { data: CoreCommand }) => void): void;
  postMessage(message: CoreEvent): void;
}

const port = (process as unknown as { parentPort?: ParentPort }).parentPort;
if (!port) {
  console.error('kelpie-core service must run as an Electron utility process; use `kelpie` (cli.ts) from a terminal');
  process.exit(2);
}

let kelpie: Kelpie | null = null;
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
    if (kelpie) return;
    if (data.resourcesDir) {
      process.env.KELPIE_VAD_PATH ??= `${data.resourcesDir}/voice/silero_vad.onnx`;
    }
    kelpie = new Kelpie({
      dataDir: data.dataDir,
      resourcesDir: data.resourcesDir,
      bridgePath: data.bridgePath,
      appVersion: data.appVersion,
      emit: post,
      prewarm: true,
    });
    kelpie
      .init()
      .then(() => {
        for (const cmd of queue.splice(0)) void kelpie!.handle(cmd);
      })
      .catch((error) => post({ type: 'log', level: 'error', message: `core init failed: ${(error as Error).stack ?? error}` }));
    return;
  }
  if (!kelpie) {
    queue.push(data);
    return;
  }
  if (data.type === 'shutdown') {
    void kelpie.shutdown().finally(() => process.exit(0));
    return;
  }
  void kelpie.handle(data);
});

const bail = (error: unknown) => post({ type: 'log', level: 'error', message: `core: ${(error as Error)?.stack ?? error}` });
process.on('uncaughtException', bail);
process.on('unhandledRejection', bail);
process.on('SIGTERM', () => void kelpie?.shutdown().finally(() => process.exit(0)));
