// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Hidden microphone page. start → open (or reuse) the stream and forward
 * 20 ms 16 kHz Int16 frames to main; stop → flush the partial frame, stop
 * forwarding, keep the stream warm; release → close everything.
 */

import { wayward } from '../shared/bridge.ts';

const SAMPLE_RATE = 16_000;

let stream: MediaStream | null = null;
let context: AudioContext | null = null;
let node: AudioWorkletNode | null = null;
let source: MediaStreamAudioSourceNode | null = null;
let forwarding = false;
let starting: Promise<void> | null = null;

/**
 * The microphone with echo cancellation against *everything* this computer
 * plays ('all', Chromium 141+): Wayward's own voice, and a video or music
 * playing here, which would otherwise reach the speech model as talk. Falls
 * back to the usual canceller (Wayward's echo is then caught by its echo check).
 */
async function openStream(): Promise<MediaStream> {
  const base = { channelCount: 1, noiseSuppression: true, autoGainControl: true };
  let s: MediaStream;
  try {
    s = await navigator.mediaDevices.getUserMedia({ audio: { ...base, echoCancellation: 'all' as unknown as boolean } });
  } catch {
    s = await navigator.mediaDevices.getUserMedia({ audio: { ...base, echoCancellation: true } });
  }
  try {
    const track = s.getAudioTracks()[0];
    const st = track?.getSettings() as Record<string, unknown> | undefined;
    const caps = (track?.getCapabilities?.() ?? {}) as Record<string, unknown>;
    wayward.send({ type: 'mic.info', text: `echoCancellation=${String(st?.echoCancellation)} (can: ${JSON.stringify(caps.echoCancellation ?? null)}), noiseSuppression=${String(st?.noiseSuppression)}, autoGainControl=${String(st?.autoGainControl)}` });
  } catch {
    // settings are only for the log
  }
  return s;
}

async function open(): Promise<void> {
  if (stream && context && node && stream.getAudioTracks().some((t) => t.readyState === 'live')) {
    if (context.state === 'suspended') await context.resume();
    return;
  }
  release();
  stream = await openStream();
  try {
    context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
  } catch {
    context = new AudioContext({ latencyHint: 'interactive' });
  }
  await context.audioWorklet.addModule('pcm-worklet.js');
  node = new AudioWorkletNode(context, 'wayward-pcm-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { targetRate: SAMPLE_RATE },
  });
  node.port.onmessage = (event: MessageEvent<{ pcm?: Int16Array; peak?: number; flushed?: boolean }>) => {
    const data = event.data;
    if (data.flushed) {
      wayward.send({ type: 'mic.state', state: 'stopped' });
      return;
    }
    if (!forwarding || !data.pcm) return;
    wayward.send({ type: 'mic.frame', pcm: data.pcm, level: Math.min(1, (data.peak ?? 0) * 1.6) });
  };
  source = context.createMediaStreamSource(stream);
  source.connect(node);
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (forwarding) wayward.send({ type: 'mic.state', state: 'error', error: 'The microphone was disconnected.', errorName: 'NotReadableError' });
      release();
    });
  }
  if (context.state === 'suspended') await context.resume();
}

async function start(): Promise<void> {
  try {
    starting = open();
    await starting;
    // After open(): opening a fresh stream calls release(), which clears forwarding.
    forwarding = true;
    wayward.send({ type: 'mic.state', state: 'capturing' });
  } catch (error) {
    forwarding = false;
    const e = error as DOMException;
    release();
    wayward.send({ type: 'mic.state', state: 'error', error: e?.message || 'The microphone could not start.', errorName: e?.name || 'Error' });
  } finally {
    starting = null;
  }
}

async function stop(): Promise<void> {
  if (starting) await starting.catch(() => undefined);
  if (!node) {
    forwarding = false;
    wayward.send({ type: 'mic.state', state: 'stopped' });
    return;
  }
  // Keep forwarding until the worklet has flushed its partial frame.
  node.port.postMessage('flush');
  window.setTimeout(() => {
    forwarding = false;
  }, 120);
}

function release(): void {
  forwarding = false;
  source?.disconnect();
  source = null;
  if (node) {
    node.port.onmessage = null;
    node.disconnect();
    node = null;
  }
  void context?.close().catch(() => undefined);
  context = null;
  for (const t of stream?.getTracks() ?? []) t.stop();
  stream = null;
}

wayward.on((push) => {
  if (push.kind !== 'mic') return;
  if (push.command === 'start') void start();
  else if (push.command === 'stop') void stop();
  else if (push.command === 'release') {
    release();
    wayward.send({ type: 'mic.state', state: 'released' });
  }
});
