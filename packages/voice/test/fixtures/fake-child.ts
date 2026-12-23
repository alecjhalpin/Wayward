/**
 * A stand-in for engine/child.ts that speaks the same protocol without
 * sherpa-onnx, for host tests.
 *
 * Audio rules: a chunk whose first sample is 1000 + n is "word n"; each word
 * chunk yields a partial, and a chunk of zeros after words closes an utterance
 * (a final listing its words). Audio of 7777 is heard but not detected (so the
 * host's fallback decode runs). A first sample of -999 kills the process.
 * `decode` answers `decoded:<samples>`.
 */

import type { ChildMessage, HostMessage } from '../../src/engine/protocol.ts';

const send = (message: ChildMessage) => process.send?.(message);

interface Entry {
  words: string[];
  utterance: number;
  fed: number;
  start: number;
  heard: boolean;
  finals: number;
}
const listens = new Map<string, Entry>();
const mode = process.env.FAKE_CHILD_MODE ?? '';

function closeUtterance(sid: string, entry: Entry): void {
  if (!entry.words.length) return;
  const text = entry.words.join(' ');
  send({ ev: 'listen.final', sid, utterance: entry.utterance, text, t0: entry.start, t1: Math.round((entry.fed / 16000) * 1000) });
  entry.utterance += 1;
  entry.finals += 1;
  entry.words = [];
}

process.on('message', (msg: HostMessage) => {
  switch (msg.op) {
    case 'init':
      if (mode === 'never-ready') return;
      if (mode === 'die-on-init') process.exit(3);
      send({ ev: 'ready', pid: process.pid });
      return;
    case 'warm':
      if (mode === 'warm-fails') send({ ev: 'warmed', id: msg.id, error: 'no models' });
      else send({ ev: 'warmed', id: msg.id, loadMs: 1 });
      return;
    case 'listen.open':
      listens.set(msg.sid, { words: [], utterance: 0, fed: 0, start: 0, heard: false, finals: 0 });
      send({ ev: 'listen.ready', sid: msg.sid });
      return;
    case 'listen.audio': {
      const entry = listens.get(msg.sid);
      if (!entry) return;
      const first = msg.pcm[0] ?? 0;
      if (first === -999) process.exit(9);
      if (first >= 1000 && first < 2000) {
        if (!entry.words.length) entry.start = Math.round((entry.fed / 16000) * 1000);
        entry.heard = true;
        entry.words.push(`w${first - 1000}`);
        send({ ev: 'listen.partial', sid: msg.sid, utterance: entry.utterance, text: entry.words.join(' ') });
      } else if (first === 0) {
        closeUtterance(msg.sid, entry);
      }
      entry.fed += msg.pcm.length;
      return;
    }
    case 'listen.stop': {
      const entry = listens.get(msg.sid);
      if (!entry) {
        send({ ev: 'listen.done', sid: msg.sid, heardSpeech: false, finals: 0 });
        return;
      }
      if (mode === 'hang-on-stop') return;
      closeUtterance(msg.sid, entry);
      listens.delete(msg.sid);
      setTimeout(() => send({ ev: 'listen.done', sid: msg.sid, heardSpeech: entry.heard, finals: entry.finals }), 5);
      return;
    }
    case 'listen.cancel':
      listens.delete(msg.sid);
      return;
    case 'decode':
      send({ ev: 'decoded', id: msg.id, text: `decoded:${msg.pcm.length}` });
      return;
    case 'unload':
      process.exit(0);
      return;
    default:
  }
});
process.on('disconnect', () => process.exit(0));
