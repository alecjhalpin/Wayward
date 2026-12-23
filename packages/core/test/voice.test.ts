// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// These tests check the macOS behaviour; they run the same on any OS (see windows.test.ts for Windows).
process.env.WAYWARD_PLATFORM ??= 'darwin';

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

import { TIMING, VoiceListener, type ListenEventIn, type ListenerDeps } from '../src/voice/listener.ts';
import { clearlyNotWake, continuation, controlWord, liveStop, matchWake, soundsUnfinished, strayWord, stopPair } from '../src/voice/wake.ts';
import { Voiceprint, VOICEPRINT } from '../src/voice/voiceprint.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── Wake word ───────────────────────────────────────────────────────────────

test('the wake word opens an utterance in many spellings', () => {
  for (const heard of ['Wayward, open Safari', 'Hey Wayward open Safari', 'hey wayword open safari', 'Waywrd, open Safari', 'uh hey Wayward, open Safari', 'OK Way ward open Safari', 'Wayward. Open Safari.']) {
    const m = matchWake(heard, 'Wayward');
    assert.ok(m, heard);
    assert.match(m.rest, /^Open safari/i, heard);
  }
});

test('a mention mid-sentence or a different word does not wake', () => {
  assert.equal(matchWake('I told Wayward to open Safari', 'Wayward'), null);
  assert.equal(matchWake('help me open Safari', 'Wayward'), null);
  assert.equal(matchWake('kettle is on', 'Wayward'), null);
  assert.equal(matchWake('', 'Wayward'), null);
});

test('just the name wakes with nothing after it', () => {
  assert.deepEqual(matchWake('Hey Wayward?', 'Wayward'), { rest: '' });
});

test('custom and multi-word names work, with or without a typed greeting', () => {
  assert.equal(matchWake('Jarvis, lock the screen', 'Hey Jarvis')?.rest, 'Lock the screen');
  assert.equal(matchWake('hey jarvis lock the screen', 'Jarvis')?.rest, 'Lock the screen');
  assert.equal(matchWake('computer, what time is it', 'Computer')?.rest, 'What time is it');
  assert.equal(matchWake('hey mac mini play music', 'Mac Mini')?.rest, 'Play music');
  assert.equal(matchWake('hey mac play music', 'Mac Mini'), null);
});

test('helpers: unfinished, control words, clearly-not-wake', () => {
  assert.ok(soundsUnfinished('email Dana that'));
  assert.ok(soundsUnfinished('open Safari and'));
  assert.ok(!soundsUnfinished('open Safari'));
  assert.equal(controlWord('Stop'), 'stop');
  assert.equal(controlWord('never mind'), 'stop');
  assert.equal(controlWord('hold on a second'), 'pause');
  assert.equal(controlWord('keep going'), 'resume');
  assert.equal(controlWord('stop the music'), null);
  assert.ok(clearlyNotWake('so then we went to the', 'Wayward'));
  assert.ok(!clearlyNotWake('hey', 'Wayward'));
});

// ── Listener ────────────────────────────────────────────────────────────────

function harness(over: Partial<ListenerDeps> = {}) {
  const log: string[] = [];
  let emit: (e: ListenEventIn) => void = () => undefined;
  const handles: { partials: string[]; cancelled: boolean }[] = [];
  const deps: ListenerDeps = {
    open: (onEvent) => {
      emit = onEvent;
      const h = { partials: [] as string[], cancelled: false };
      handles.push(h);
      return {
        accept: () => undefined,
        setPartials: (m) => h.partials.push(m),
        stop: async () => '',
        cancel: () => {
          h.cancelled = true;
        },
      };
    },
    wakeWord: () => 'Wayward',
    selfSpeaking: () => false,
    expectingAnswer: () => false,
    busy: () => false,
    onState: (s, via) => log.push(`state:${s}${via ? `:${via}` : ''}`),
    onPartial: (t) => log.push(`partial:${t}`),
    onLevel: () => undefined,
    onWarm: () => log.push('warm'),
    onPause: (t) => log.push(`pause:${t}`),
    onResume: () => log.push('resume'),
    onCommand: (t, info) => log.push(`command:${t}:${info.via}`),
    log: () => undefined,
    ...over,
  };
  const l = new VoiceListener(deps);
  return { l, log, handles, say: (e: ListenEventIn) => emit(e) };
}

const speech = (u: number): ListenEventIn => ({ type: 'speech', utterance: u, t0: u * 1000 });
const partial = (u: number, text: string): ListenEventIn => ({ type: 'partial', utterance: u, text });
const final = (u: number, text: string): ListenEventIn => ({ type: 'final', utterance: u, text, t0: u * 1000, t1: u * 1000 + 800 });

test('ambient: speech without the name is dropped; with it, a pause sends the command', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness();
    l.startAmbient();
    say(speech(0));
    say(partial(0, 'so anyway'));
    say(final(0, 'So anyway, the meeting moved.'));
    assert.ok(!log.some((x) => x.startsWith('command')));
    say(speech(1));
    say(partial(1, 'Hey Wayward open'));
    assert.ok(log.includes('state:addressed:wake'));
    assert.ok(log.includes('warm'));
    say(final(1, 'Hey Wayward, open Safari.'));
    assert.ok(log.includes('pause:Open Safari.'));
    mock.timers.tick(TIMING.endpointMs - 1);
    assert.ok(!log.some((x) => x.startsWith('command')));
    mock.timers.tick(1);
    assert.ok(log.includes('command:Open Safari.:wake'));
    assert.equal(log.at(-1), 'state:conversation');
  } finally {
    mock.timers.reset();
  }
});

test('talking again during the pause cancels it and joins the command', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness();
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Wayward, email Dana'));
    mock.timers.tick(TIMING.endpointMs - 100);
    say(speech(1));
    assert.ok(log.includes('resume'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(!log.some((x) => x.startsWith('command')));
    say(final(1, "that I'm running late."));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.includes("command:Email Dana that I'm running late.:wake"));
  } finally {
    mock.timers.reset();
  }
});

test('an unfinished command waits longer; just the name waits for the rest', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness();
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Wayward?'));
    mock.timers.tick(3000);
    assert.ok(log.includes('state:addressed:wake'));
    assert.ok(!log.some((x) => x.startsWith('command')));
    say(speech(1));
    say(final(1, 'search the web for'));
    mock.timers.tick(TIMING.endpointMs + 10);
    assert.ok(!log.some((x) => x.startsWith('command')), 'unfinished: still waiting');
    mock.timers.tick(TIMING.unfinishedMs);
    assert.ok(log.includes('command:search the web for:wake'));
  } finally {
    mock.timers.reset();
  }
});

test('the name alone times out back to ambient', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness();
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Hey Wayward'));
    mock.timers.tick(TIMING.wakeOnlyMs + 1);
    assert.equal(log.at(-1), 'state:ambient');
    assert.ok(!log.some((x) => x.startsWith('command')));
  } finally {
    mock.timers.reset();
  }
});

test('control words send at once', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness();
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Wayward, stop!'));
    assert.ok(log.includes('command:Stop!:wake'));
  } finally {
    mock.timers.reset();
  }
});

test('the hotkey addresses without the name, and a second press sends now', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness();
    l.startAmbient();
    l.press();
    assert.ok(log.includes('state:addressed:hotkey'));
    say(speech(0));
    say(partial(0, 'open notes'));
    l.press();
    assert.ok(log.includes('command:open notes:hotkey'));
  } finally {
    mock.timers.reset();
  }
});

test('hotkey session without always-listening closes after the command', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say, handles } = harness();
    l.press();
    assert.equal(l.state, 'addressed');
    say(speech(0));
    say(final(0, 'Open Calculator'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.includes('command:Open Calculator:hotkey'));
    assert.equal(l.state, 'off');
    assert.equal(log.at(-1), 'state:off');
    assert.ok(handles[0].cancelled);
  } finally {
    mock.timers.reset();
  }
});

test('a question from the task is answered without the name', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let asking = true;
    const { l, log, say } = harness({ expectingAnswer: () => asking });
    l.startAmbient();
    say(speech(0));
    assert.ok(log.includes('state:addressed:answer'));
    say(final(0, 'The one from Tuesday'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.includes('command:The one from Tuesday:answer'));
    asking = false;
  } finally {
    mock.timers.reset();
  }
});

test('Wayward does not hear its own voice', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let speaking = true;
    const { l, log, say } = harness({ selfSpeaking: () => speaking });
    l.startAmbient();
    say(speech(0));
    say(partial(0, 'Wayward got stuck'));
    say(final(0, 'Wayward got stuck and stopped.'));
    speaking = false;
    mock.timers.tick(5000);
    assert.ok(!log.some((x) => x.startsWith('state:addressed') || x.startsWith('command')));
  } finally {
    mock.timers.reset();
  }
});

test('partials are decoded only at the head of utterances while ambient', () => {
  const { l, say, handles } = harness();
  l.startAmbient();
  assert.equal(handles[0].partials.at(-1), 'head');
  say(speech(0));
  say(partial(0, 'Wayward open'));
  assert.equal(handles[0].partials.at(-1), 'all');
  l.cancel();
  assert.equal(handles.at(-1)!.partials.at(-1), 'head');
});

test('a lone word one letter from stop is a stop', () => {
  assert.equal(controlWord('Stock.'), 'stop');
  assert.equal(controlWord('Stopp'), 'stop');
  assert.equal(controlWord('Shop'), 'stop');
  assert.equal(controlWord('Save'), null);
  assert.equal(controlWord('Stock up on milk'), null);
});

// ── Conversation ────────────────────────────────────────────────────────────

function inConversation(over: Partial<ListenerDeps> = {}) {
  const h = harness(over);
  h.l.startAmbient();
  h.say(speech(0));
  h.say(final(0, 'Wayward, open Messages.'));
  mock.timers.tick(TIMING.endpointMs);
  assert.ok(h.log.includes('command:Open Messages.:wake'));
  assert.equal(h.l.state, 'conversation');
  return h;
}

test('after a command the conversation goes on without the name', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { log, say, l } = inConversation();
    say(speech(1));
    assert.ok(log.includes('state:addressed:conversation'));
    say(final(1, 'Text Sammy that I am on my way.'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.includes('command:Text Sammy that I am on my way.:conversation'));
    // Saying the name anyway is fine: it is dropped from the command.
    say(speech(2));
    say(final(2, 'Wayward, and call her too.'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.includes('command:And call her too.:conversation'));
    assert.equal(l.state, 'conversation');
  } finally {
    mock.timers.reset();
  }
});

test('"stop listening" ends the conversation; then only the name works', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { log, say, l } = inConversation();
    say(speech(1));
    say(final(1, 'Okay, stop listening.'));
    assert.equal(l.state, 'ambient');
    assert.equal(log.at(-1), 'state:ambient');
    assert.ok(!log.some((x) => x.startsWith('command') && x.includes('listening')));
    say(speech(2));
    say(final(2, 'Open Safari.'));
    mock.timers.tick(TIMING.endpointMs * 2);
    assert.ok(!log.some((x) => x.startsWith('command:Open Safari')));
    say(speech(3));
    say(final(3, 'Hey Wayward, open Safari.'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.includes('command:Open Safari.:wake'));
  } finally {
    mock.timers.reset();
  }
});

test('a quiet minute ends the conversation, counted from when Wayward is idle', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let busy = true;
    const { l } = inConversation({ busy: () => busy });
    mock.timers.tick(TIMING.conversationMs * 3);
    assert.equal(l.state, 'conversation', 'still working: the conversation waits');
    busy = false;
    l.keepConversation();
    mock.timers.tick(TIMING.conversationMs - 1);
    assert.equal(l.state, 'conversation');
    mock.timers.tick(1);
    assert.equal(l.state, 'ambient');
  } finally {
    mock.timers.reset();
  }
});

test('during a task, speech in a conversation goes to core (to steer it); stop is immediate', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { log, say } = inConversation({ busy: () => true });
    say(speech(1));
    say(final(1, 'Make it four instead.'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.includes('command:Make it four instead.:conversation'));
    say(speech(2));
    say(final(2, 'Stop.'));
    assert.ok(log.includes('command:Stop.:wake'));
  } finally {
    mock.timers.reset();
  }
});

test('stop-listening phrases', () => {
  for (const t of ['Stop listening.', 'That’s all, thanks.', 'Thank you!', 'Okay, goodbye', 'Go to sleep']) assert.equal(controlWord(t), 'sleep', t);
  for (const t of ['Thanks, now open Safari', 'Stop the music', 'Stop']) assert.notEqual(controlWord(t), 'sleep', t);
});

test('"stop" needs no name while Wayward is busy, even over its own voice', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let busy = false;
    const { l, log, say } = harness({ busy: () => busy, selfSpeaking: () => busy });
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Stop.'));
    assert.ok(!log.some((x) => x.startsWith('command')), 'idle: a stray "stop" is nothing');
    busy = true;
    say(speech(1));
    say(final(1, 'Stop!'));
    assert.ok(log.includes('command:Stop!:wake'));
    say(speech(2));
    say(final(2, 'Stop the music'));
    assert.ok(!log.some((x) => x.startsWith('command:Stop the')));
  } finally {
    mock.timers.reset();
  }
});

// ── Fluid timing ────────────────────────────────────────────────────────────

test('a finished sentence sends almost at once; a short one waits longer', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness();
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Wayward, open Safari and search for flights.'));
    mock.timers.tick(TIMING.completeMs);
    assert.ok(log.includes('command:Open Safari and search for flights.:wake'));
    say(speech(1));
    say(final(1, 'Wayward, email Dana'));
    mock.timers.tick(TIMING.completeMs);
    assert.ok(!log.some((x) => x.startsWith('command:Email')), 'two words: maybe more coming');
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(log.some((x) => x.startsWith('command:Email Dana')));
  } finally {
    mock.timers.reset();
  }
});

test('live words go to speculation once there are three', () => {
  const drafts: string[] = [];
  const { l, say } = harness({ onDraft: (t) => drafts.push(t) });
  l.startAmbient();
  say(speech(0));
  say(partial(0, 'Wayward open'));
  say(partial(0, 'Wayward open Safari and'));
  assert.deepEqual(drafts, ['Open Safari and']);
  l.dispose();
});

test('talking over Wayward: its own echo is dropped, the user is heard', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let speaking = true;
    let stopped = 0;
    const { l, log, say } = harness({
      selfSpeaking: () => speaking,
      expectingAnswer: () => true,
      isEcho: (t) => /dana/i.test(t),
      onBargeIn: () => {
        stopped += 1;
        speaking = false;
      },
    });
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Send email to Dana Ruiz.'));
    assert.ok(!log.some((x) => x.startsWith('command')), 'echo of Wayward dropped');
    say(speech(1));
    say(final(1, 'Yes, send it.'));
    mock.timers.tick(TIMING.completeMs);
    assert.equal(stopped, 1);
    assert.ok(log.includes('command:Yes, send it.:answer'));
  } finally {
    mock.timers.reset();
  }
});

test('answering over Wayward shows the words live; its own echo never does', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let speaking = true;
    let stopped = 0;
    const { l, log, say } = harness({
      selfSpeaking: () => speaking,
      expectingAnswer: () => true,
      isEcho: (t) => /dana|ruiz|who/i.test(t),
      onBargeIn: () => {
        stopped += 1;
        speaking = false;
      },
    });
    l.startAmbient();
    // Wayward's own question, picked up by the mic: never shown, never sent.
    say(speech(0));
    say(partial(0, 'Who is Dana'));
    assert.ok(!log.some((x) => x.startsWith('partial')), 'echo partial hidden');
    say(final(0, 'Who is Dana Ruiz?'));
    assert.ok(!log.some((x) => x.startsWith('command')));
    // The user answers while Wayward is still talking: words show as they come.
    speaking = true;
    say(speech(1));
    say(partial(1, 'The one from'));
    assert.equal(stopped, 1, 'Wayward stops talking');
    assert.ok(log.includes('partial:The one from'));
    say(final(1, 'The one from marketing.'));
    mock.timers.tick(TIMING.completeMs);
    assert.ok(log.includes('command:The one from marketing.:answer'));
  } finally {
    mock.timers.reset();
  }
});

test('words taken early over Wayward are dropped if the final turns out to be its echo', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness({
      selfSpeaking: () => true,
      expectingAnswer: () => true,
      isEcho: (t) => /dana ruiz/i.test(t),
    });
    l.startAmbient();
    say(speech(0));
    say(partial(0, 'Donna'));
    assert.ok(log.includes('partial:Donna'));
    say(final(0, 'Send to Dana Ruiz.'));
    mock.timers.tick(TIMING.unfinishedMs + 100);
    assert.ok(!log.some((x) => x.startsWith('command')), 'echo dropped at the final');
  } finally {
    mock.timers.reset();
  }
});

test('a decisive reply sends with no pause; a decline acts on live words', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness({ expectingAnswer: () => true, decisive: (t, fin) => (fin ? /yes|cancel/i.test(t) : /cancel/i.test(t)) });
    l.startAmbient();
    say(speech(0));
    say(final(0, 'Yes.'));
    assert.ok(log.includes('command:Yes.:answer'));
    say(speech(1));
    say(partial(1, 'cancel'));
    assert.ok(log.includes('command:cancel:answer'));
  } finally {
    mock.timers.reset();
  }
});

// ── Stop, the way people say it mid-task ───────────────────────────────────

test('"stop" with a lead-in, repeated, or with the name is still stop', () => {
  for (const t of ['No, stop.', 'Stop, stop!', 'Stop. Stop. Stop.', 'Okay stop it', 'Hey, stop now.', 'Wait, stop!', 'No no stop', 'Just stop.', 'Stop. Stock.']) {
    assert.equal(controlWord(t), 'stop', t);
  }
  assert.equal(controlWord('Wayward, stop!', 'Wayward'), 'stop');
  assert.equal(controlWord('Stop, Wayword.', 'Wayward'), 'stop');
  assert.equal(controlWord('Stocks.'), 'stop');
  assert.equal(controlWord('Top.'), 'stop');
  for (const t of ['Stop the music', 'No', 'Okay', 'Stop Spotify', 'Stock up on milk', 'Shop for shoes', 'No, open Safari', 'Stay', 'Save it']) {
    assert.notEqual(controlWord(t, 'Wayward'), 'stop', t);
  }
  // "wait" alone still pauses.
  assert.equal(controlWord('Wait'), 'pause');
});

test('during a task "no, stop" works without the name, in or out of a conversation', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness({ busy: () => true });
    l.startAmbient();
    say(speech(0));
    say(final(0, 'No, stop!'));
    assert.ok(log.includes('command:No, stop!:wake'));
    const c = inConversation({ busy: () => true });
    c.say(speech(1));
    c.say(final(1, 'Stop, stop.'));
    assert.ok(c.log.includes('command:Stop, stop.:wake'), 'sent at once, no pause');
  } finally {
    mock.timers.reset();
  }
});

test('a stray word is one word that is no command', () => {
  assert.equal(strayWord('Listening.'), true);
  assert.equal(strayWord('Okay.'), true);
  assert.equal(strayWord('Stop.'), false);
  assert.equal(strayWord('Pause'), false);
  assert.equal(strayWord('Spotify', (t) => /spotify/i.test(t)), false);
  assert.equal(strayWord('Open Safari'), false);
});

test('"…and open it" right after a command joins it into one sentence', () => {
  assert.equal(continuation('Go to Google.', 'And Open it.'), 'Go to Google and Open it.');
  assert.equal(continuation('Open Safari', 'then search for flights'), 'Open Safari then search for flights');
  assert.equal(continuation('Go to Google.', 'Open Mail.'), null);
  assert.equal(continuation('Go to Google.', 'And.'), null);
  assert.equal(continuation('Go to Google.', 'Andrew is here'), null);
});

// ── Stop, at once ───────────────────────────────────────────────────────────

const tailPartial = (u: number, text: string): ListenEventIn => ({ type: 'partial', utterance: u, text, tail: true });

test('live stop: only the plain word, never a mishearing or "cancel"', () => {
  for (const t of ['Stop', 'stop.', 'No, stop!', 'Okay stop it', 'Wayward, stop', 'stop stop', 'Stop now please']) assert.ok(liveStop(t, 'Wayward'), t);
  for (const t of ['Shop', 'Stopped.', 'Cancel', 'Stop the music', 'stop at the bridge', '']) assert.ok(!liveStop(t, 'Wayward'), t);
  for (const t of ['and then he said stop stop', 'blah blah Wayward stop', 'whatever, stop Wayward', 'yeah stop, stop it']) assert.ok(stopPair(t, 'Wayward'), t);
  for (const t of ['so the parking stop stop is honestly terrible', 'I end up Wayward stop circling the block']) assert.ok(stopPair(t, 'Wayward'), `in the middle: ${t}`);
  for (const t of ['get off at the next stop', 'stop', 'please stop', 'non stop', 'stop the car and stop the music']) assert.ok(!stopPair(t, 'Wayward'), t);
});

test('while busy, "stop" acts on the live words, and its final does nothing more', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stops: number[] = [];
    const { l, log, say } = harness({ busy: () => true, onStop: () => stops.push(1) });
    l.startAmbient();
    say(speech(0));
    say(partial(0, 'Stop'));
    assert.equal(stops.length, 1, 'stopped before the utterance ended');
    say(final(0, 'Stop.'));
    assert.equal(stops.length, 1, 'once');
    assert.ok(!log.some((x) => x.startsWith('command')));
    // Idle: a partial "stop" does nothing.
    const idle = harness({ busy: () => false, onStop: () => stops.push(2) });
    idle.l.startAmbient();
    idle.say(speech(0));
    idle.say(partial(0, 'Stop'));
    assert.ok(!stops.includes(2));
  } finally {
    mock.timers.reset();
  }
});

test('while busy, partials follow long utterances to their end, so "stop" said over other talk is heard', () => {
  let busy = false;
  const stops: string[] = [];
  const { l, say, handles, log } = harness({ busy: () => busy, onStop: () => stops.push('stop') });
  l.startAmbient();
  assert.equal(handles[0].partials.at(-1), 'head');
  busy = true;
  l.syncPartials();
  assert.equal(handles[0].partials.at(-1), 'tail');
  say(speech(0));
  say(partial(0, 'so anyway we drove'));
  say(tailPartial(0, 'Wayward open Mail'));
  assert.equal(l.state, 'ambient', 'the latest words of a long utterance never wake');
  say(tailPartial(0, 'at the next stop'));
  assert.equal(stops.length, 0);
  say(tailPartial(0, 'the bus stop, stop'));
  assert.equal(stops.length, 1);
  busy = false;
  say(final(0, 'so anyway we drove to the bus stop, stop'));
  say(speech(1));
  assert.equal(handles[0].partials.at(-1), 'head', 'idle again: head only');
  assert.ok(!log.some((x) => x.startsWith('command')));
});

test('"stop" after other words in a command stops, and the rest is not sent as a new task', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stops: number[] = [];
    const { log, say } = inConversation({ busy: () => true, onStop: () => stops.push(1) });
    say(speech(1));
    say(final(1, 'Make it bigger'));
    say(speech(2));
    say(partial(2, 'No, stop'));
    assert.equal(stops.length, 1);
    mock.timers.tick(TIMING.unfinishedMs * 2);
    assert.ok(!log.some((x) => x.startsWith('command:Make it bigger')), 'dropped');
  } finally {
    mock.timers.reset();
  }
});

test('a question is waiting: "cancel" is an answer, only "stop" stops', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stops: number[] = [];
    const { l, log, say } = harness({ busy: () => true, expectingAnswer: () => true, onStop: () => stops.push(1) });
    l.startAmbient();
    say(speech(0));
    say(partial(0, 'Cancel'));
    say(final(0, 'Cancel.'));
    mock.timers.tick(TIMING.endpointMs);
    assert.equal(stops.length, 0);
    assert.ok(log.includes('command:Cancel.:answer'));
    say(speech(1));
    say(partial(1, 'Stop'));
    assert.equal(stops.length, 1);
  } finally {
    mock.timers.reset();
  }
});

// ── Whose voice ─────────────────────────────────────────────────────────────

const v = (...xs: number[]) => Float32Array.from(xs);
const finalV = (u: number, text: string, voice: Float32Array): ListenEventIn => ({ type: 'final', utterance: u, text, t0: u * 1000, t1: u * 1000 + 800, voice });

test('in a conversation, someone else\'s voice is not a command; the user\'s and the name still are', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const me = v(1, 0, 0);
    const voiceOf = (x: Float32Array): 'user' | 'other' | 'unknown' => (x[0] > 0.9 ? 'user' : x[1] > 0.9 ? 'other' : 'unknown');
    const enrolled: Array<{ n: number; strong: boolean }> = [];
    const h = harness({ voiceOf, enroll: (vs, strong) => enrolled.push({ n: vs.length, strong }) });
    h.l.startAmbient();
    h.say(speech(0));
    h.say(finalV(0, 'Wayward, open Messages.', me));
    mock.timers.tick(TIMING.endpointMs);
    assert.deepEqual(enrolled, [{ n: 1, strong: true }], 'a command by name teaches the voice');
    h.say(speech(1));
    h.say(finalV(1, 'Did you see the game last night?', v(0, 1, 0)));
    mock.timers.tick(TIMING.unfinishedMs);
    assert.ok(!h.log.some((x) => x.includes('game')), 'someone else: dropped');
    assert.equal(h.l.state, 'conversation', 'the conversation goes on');
    h.say(speech(2));
    h.say(finalV(2, 'Wayward, open Notes.', v(0, 1, 0)));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(h.log.includes('command:Open Notes.:conversation'), 'anyone can use the name');
    h.say(speech(3));
    h.say(finalV(3, 'Now open Safari.', me));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(h.log.includes('command:Now open Safari.:conversation'));
    h.say(speech(4));
    h.say(final(4, 'And Mail too.'));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(h.log.includes('command:And Mail too.:conversation'), 'no voiceprint (short): kept');
  } finally {
    mock.timers.reset();
  }
});

test('someone else cannot answer Wayward\'s question', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const h = harness({ expectingAnswer: () => true, voiceOf: (x) => (x[1] > 0.9 ? 'other' : 'user') });
    h.l.startAmbient();
    h.say(speech(0));
    h.say(finalV(0, 'Yes, go ahead.', v(0, 1, 0)));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(!h.log.some((x) => x.startsWith('command')));
    h.say(speech(1));
    h.say(finalV(1, 'Yes, go ahead.', v(1, 0, 0)));
    mock.timers.tick(TIMING.endpointMs);
    assert.ok(h.log.includes('command:Yes, go ahead.:answer'));
  } finally {
    mock.timers.reset();
  }
});

test('the voiceprint learns from commands, then tells the user from others, and persists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-vp-'));
  const file = path.join(dir, 'voiceprint.json');
  try {
    const rand = (seed: number) => {
      let x = seed;
      return () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) - 0.5;
    };
    const base = Array.from({ length: 192 }, rand(1));
    const other = Array.from({ length: 192 }, rand(2));
    const near = (b: number[], seed: number, k = 0.6) => {
      const r = rand(seed);
      return b.map((x) => x + r() * k);
    };
    const vp = new Voiceprint({ file });
    assert.equal(vp.verdict(base), 'unknown', 'nothing learned yet');
    vp.enroll([near(base, 10)], true);
    assert.equal(vp.verdict(other), 'unknown', 'still learning');
    vp.enroll([near(base, 11)], true);
    assert.ok(vp.ready);
    assert.equal(vp.verdict(near(base, 20)), 'user');
    assert.equal(vp.verdict(other), 'other');
    vp.enroll([other], true);
    assert.equal(vp.size, VOICEPRINT.minSamples, 'a clearly different voice using the name is not learned');
    const again = new Voiceprint({ file });
    assert.equal(again.size, 2);
    assert.equal(again.verdict(near(base, 21)), 'user');
    again.reset();
    assert.ok(!fs.existsSync(file));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('answering over Wayward with words of its own question: the user\'s voice is not taken for its echo', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { l, log, say } = harness({
      selfSpeaking: () => true,
      expectingAnswer: () => true,
      isEcho: (t) => /^(safari|chrome|safari or chrome)\W*$/i.test(t.trim()),
      voiceOf: (x) => (x[0] > 0.9 ? 'user' : 'unknown'),
    });
    l.startAmbient();
    say(speech(0));
    say(finalV(0, 'Safari or Chrome?', v(0, 0, 1)));
    assert.ok(!log.some((x) => x.startsWith('command')), 'Wayward\'s own voice: dropped');
    say(speech(1));
    say(finalV(1, 'Chrome.', v(1, 0, 0)));
    mock.timers.tick(TIMING.completeMs);
    assert.ok(log.includes('command:Chrome.:answer'), 'the user\'s voice: an answer');
  } finally {
    mock.timers.reset();
  }
});

test('an answer that runs on past Wayward\'s question is the user, even in the question\'s words', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let speaking = true;
    const { l, log, say } = harness({
      selfSpeaking: () => speaking,
      expectingAnswer: () => true,
      isEcho: (t) => /^(safari|chrome|safari or chrome|or chrome chrome)\W*$/i.test(t.trim().replace(/[?,.]/g, '')),
    });
    l.startAmbient();
    const frame = new Int16Array(1600); // 100 ms
    for (let i = 0; i < 20; i += 1) l.accept(frame); // Wayward talks for 2 s
    say(speech(0));
    say({ type: 'final', utterance: 0, text: 'Safari or Chrome?', t0: 500, t1: 1900 });
    assert.ok(!log.some((x) => x.startsWith('command')), 'within its voice: echo');
    say({ type: 'speech', utterance: 1, t0: 1950 }); // begins under the question's last word
    speaking = false;
    for (let i = 0; i < 15; i += 1) l.accept(frame); // 1.5 s more, Wayward quiet
    say({ type: 'final', utterance: 1, text: 'Or Chrome? Chrome.', t0: 1950, t1: 3300 });
    mock.timers.tick(TIMING.completeMs);
    assert.ok(log.includes('command:Or Chrome? Chrome.:answer'), 'went on after Wayward stopped: the user');
  } finally {
    mock.timers.reset();
  }
});
