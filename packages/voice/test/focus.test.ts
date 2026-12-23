/**
 * The personal-VAD focus: with the user's voiceprint, a long utterance that
 * mixes the user and another voice keeps only the user's stretches. A fake
 * embedder reads who is talking from the sample values (0.3: user, 0.6: other).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FOCUS, focusUser, quietest, scoreWindows } from '../src/engine/focus.ts';
import { SAMPLE_RATE } from '../src/engine/listen-session.ts';

const vp = { centroid: [1, 0], other: 0.35, user: 0.5 };
/** Mostly-user windows point at the centroid, mostly-other ones away from it. */
const embed = async (w: Float32Array) => {
  let user = 0;
  let other = 0;
  for (const x of w) {
    if (Math.abs(x - 0.3) < 0.01) user += 1;
    else if (Math.abs(x - 0.6) < 0.01) other += 1;
  }
  const u = user / w.length;
  const o = other / w.length;
  return [u, o];
};
const voice = (who: 'user' | 'other' | 'quiet', s: number) => new Float32Array(Math.round(s * SAMPLE_RATE)).fill(who === 'user' ? 0.3 : who === 'other' ? 0.6 : 0);
const join = (...parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

test('the user, then someone else in the same breath: only the user is kept', async () => {
  const mix = join(voice('user', 2), voice('other', 4));
  const kept = await focusUser(mix, embed, vp);
  assert.ok(kept, 'mixed');
  const userSamples = kept!.filter((x) => Math.abs(x - 0.3) < 0.01).length;
  const otherSamples = kept!.filter((x) => Math.abs(x - 0.6) < 0.01).length;
  assert.ok(userSamples >= 1.9 * SAMPLE_RATE, `user kept: ${userSamples}`);
  assert.ok(otherSamples < 1.2 * SAMPLE_RATE, `little of the other voice: ${otherSamples}`);
});

test('someone else, then the user: the user\'s command at the end is kept', async () => {
  const mix = join(voice('other', 5), voice('user', 2));
  const kept = await focusUser(mix, embed, vp);
  assert.ok(kept);
  assert.ok(kept!.length < mix.length / 2);
});

test('one voice only, or too short: nothing to do', async () => {
  assert.equal(await focusUser(voice('user', 6), embed, vp), null);
  assert.equal(await focusUser(voice('other', 6), embed, vp), null, 'no user window: left to voice match');
  assert.equal(await focusUser(join(voice('user', 1), voice('other', 1)), embed, vp), null, 'under the minimum');
  assert.ok(FOCUS.minSamples > 2 * SAMPLE_RATE);
});

test('windows cover the whole utterance, including its end', async () => {
  const w = await scoreWindows(voice('user', 3.2), embed, vp);
  assert.equal(w.at(-1)!.end, Math.round(3.2 * SAMPLE_RATE));
  assert.ok(w.every((x) => x.who === 'user'));
});

test('the cut lands in the pause between the voices, not a window past it', async () => {
  for (const userFirst of [true, false]) {
    const parts = userFirst ? [voice('user', 2.3), voice('quiet', 0.1), voice('other', 4.1)] : [voice('other', 4.1), voice('quiet', 0.1), voice('user', 2.3)];
    const kept = await focusUser(join(...parts), embed, vp);
    assert.ok(kept, 'mixed');
    const other = kept!.filter((x) => Math.abs(x - 0.6) < 0.01).length;
    const user = kept!.filter((x) => Math.abs(x - 0.3) < 0.01).length;
    assert.equal(other, 0, `no other voice (${userFirst ? 'user first' : 'other first'})`);
    assert.equal(user, Math.round(2.3 * SAMPLE_RATE));
  }
});

test('quietest picks the silent frame', async () => {
  const s = join(voice('user', 1), voice('quiet', 0.05), voice('other', 1));
  const at = quietest(s, 0, s.length);
  assert.ok(at >= SAMPLE_RATE && at <= SAMPLE_RATE + 0.05 * SAMPLE_RATE, String(at));
});
