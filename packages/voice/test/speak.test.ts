/**
 * System voice output. `/bin/sleep` stands in for `say` (same argument shape:
 * options, `--`, then the text), so the tests make no sound but still spawn,
 * wait for and kill real processes.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { SystemSpeaker, sayArgs, textForSay, voiceForLanguage } from '../src/speak.ts';

// `/bin/sleep` stands in for the speech process; Windows has none.
const noSleep = process.platform === 'win32' ? 'no /bin/sleep on Windows' : false;

test('text goes after -- so it can never be read as an option', () => {
  assert.deepEqual(sayArgs('-v Bad'), ['--', '-v Bad']);
  assert.deepEqual(sayArgs('hi', { voice: 'Samantha', rate: 190.4 }), ['-v', 'Samantha', '-r', '190', '--', 'hi']);
});

test('control characters and runs of space are cleaned', () => {
  assert.equal(textForSay('  hello\u0000\n\tworld \u0007 '), 'hello world');
  assert.equal(textForSay('x'.repeat(10) + ' ' + 'y'.repeat(30_000)).length, 10);
});

test('speak resolves when the process finishes; calls queue in order', { skip: noSleep }, async () => {
  const speaker = new SystemSpeaker({ sayPath: '/bin/sleep' });
  const order: string[] = [];
  const started = performance.now();
  await Promise.all([speaker.speak('0.1').then(() => order.push('a')), speaker.speak('0.1').then(() => order.push('b'))]);
  assert.deepEqual(order, ['a', 'b']);
  assert.ok(performance.now() - started >= 190, 'the second waited for the first');
});

test('stop kills what is speaking and resolves everything queued', { skip: noSleep }, async () => {
  const speaker = new SystemSpeaker({ sayPath: '/bin/sleep' });
  const started = performance.now();
  const first = speaker.speak('30');
  const second = speaker.speak('30');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(speaker.speaking);
  speaker.stop();
  await Promise.all([first, second]);
  assert.ok(performance.now() - started < 2000);
  assert.equal(speaker.speaking, false);
});

test('empty text resolves at once without spawning', async () => {
  const speaker = new SystemSpeaker({ sayPath: '/nonexistent/say' });
  await speaker.speak('   ');
  await speaker.speak('...');
});

test('a failing voice rejects, and the queue moves on', { skip: noSleep }, async () => {
  const speaker = new SystemSpeaker({ sayPath: '/bin/sleep' });
  await assert.rejects(speaker.speak('not-a-number'), /exited with code 1/);
  await speaker.speak('0.01');
  const missing = new SystemSpeaker({ sayPath: '/nonexistent/say' });
  await assert.rejects(missing.speak('hello'), /ENOENT/);
});

const VOICES = `Alice               it_IT    # Ciao! Mi chiamo Alice.
Anna                de_DE    # Hallo! Ich heiße Anna.
Anna (Enhanced)     de_DE    # Hallo! Ich heiße Anna.
Eddy (German (Germany)) de_DE    # Hallo! Ich heiße Eddy.
Kyoko               ja_JP    # こんにちは! 私の名前はKyokoです。
Sinji               zh_HK    # 您好！我叫 Sinji。
Tingting            zh_CN    # 你好！我叫婷婷。
Luciana             pt_BR    # Olá, meu nome é Luciana.
Joana               pt_PT    # Olá! Chamo-me Joana.
Samantha            en_US    # Hello! My name is Samantha.
`;

test('the voice for a language: its locale, an enhanced voice first', () => {
  assert.equal(voiceForLanguage(VOICES, 'de'), 'Anna (Enhanced)');
  assert.equal(voiceForLanguage(VOICES, 'ja'), 'Kyoko');
  assert.equal(voiceForLanguage(VOICES, 'zh'), 'Tingting');
  assert.equal(voiceForLanguage(VOICES, 'yue'), 'Sinji');
  assert.equal(voiceForLanguage(VOICES, 'pt'), 'Luciana');
  assert.equal(voiceForLanguage(VOICES, 'ko'), null);
});

test('Windows gets the language for the driver to pick a voice; a named voice wins', () => {
  assert.deepEqual(sayArgs('hallo', { language: 'de' }), ['-l', 'de', '--', 'hallo']);
  assert.deepEqual(sayArgs('hallo', { voice: 'Anna', language: 'de' }), ['-v', 'Anna', '--', 'hallo']);
});

test('macOS speaks another language with a voice for it, looked up once', { skip: noSleep }, async () => {
  const calls: string[][] = [];
  let lists = 0;
  const speaker = new SystemSpeaker({
    language: 'de',
    listVoices: async () => {
      lists += 1;
      return VOICES;
    },
    spawn: (_cmd, args) => {
      calls.push(args);
      return spawn('/bin/sleep', ['0']);
    },
  });
  await speaker.speak('Hallo');
  await speaker.speak('Nochmal');
  speaker.setLanguage('en');
  await speaker.speak('Hello');
  assert.equal(lists, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['-v', 'Anna (Enhanced)']);
  assert.deepEqual(calls[1].slice(0, 2), ['-v', 'Anna (Enhanced)']);
  assert.deepEqual(calls[2], ['--', 'Hello']);
});
