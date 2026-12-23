// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
process.env.WAYWARD_PLATFORM ??= 'darwin';

import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LANGUAGES, languageInfo, resolveLanguage } from '@wayward/protocol';
import { firstUserMessage } from '../src/agent/prompt.ts';
import { plainYes, systemLocales, voiceApproval } from '../src/wayward.ts';
import { IRREVERSIBLE_WORDS, matchRiskWord, NOTABLE_WORDS } from '../src/safety/lists.ts';
import { SettingsStore } from '../src/store.ts';
import { compact, setSpokenLanguage, spokenWords, VOCAB_CODES, vocabFor } from '../src/voice/lang.ts';
import { continuation, controlWord, hasStopWord, liveStop, matchWake, soundsUnfinished, stopPair } from '../src/voice/wake.ts';

afterEach(() => setSpokenLanguage('en'));

// ── Choosing the language ───────────────────────────────────────────────────

test('the language is the setting, else the first system language Wayward speaks, else English', () => {
  assert.equal(resolveLanguage('de', ['fr-FR']).code, 'de');
  assert.equal(resolveLanguage('auto', ['nb-NO', 'pt-BR', 'en-US']).code, 'pt');
  assert.equal(resolveLanguage('auto', ['zh-Hans-CN']).code, 'zh');
  assert.equal(resolveLanguage('auto', ['zh-HK']).code, 'yue');
  assert.equal(resolveLanguage('auto', ['tl-PH']).code, 'fil');
  assert.equal(resolveLanguage('auto', ['sw-KE']).code, 'en');
  assert.equal(resolveLanguage('xx', []).code, 'en');
  assert.equal(languageInfo('ja_JP')?.speech, 'asia');
  assert.equal(languageInfo('tr-TR')?.speech, 'multi');
  assert.equal(languageInfo('de-AT')?.speech, 'eu');
});

test('every language has its own stop, yes and no words, and a model hint where it needs one', () => {
  for (const lang of LANGUAGES) {
    if (lang.code === 'en') continue;
    const vocab = vocabFor(lang.code);
    assert.ok(vocab, `${lang.code} has a vocabulary`);
    assert.ok(vocab.stop.length && vocab.yes.length && vocab.no.length && vocab.shallI, lang.code);
    if (lang.speech === 'multi') assert.ok(lang.asr, `${lang.code} has a Qwen3-ASR language name`);
  }
  for (const code of VOCAB_CODES) assert.ok(languageInfo(code), `${code} is a listed language`);
});

test('system locales come from Wayward.app first, then the environment', () => {
  const locales = systemLocales({ WAYWARD_LOCALES: 'de-DE,en-US', LANG: 'fr_FR.UTF-8' });
  assert.deepEqual(locales.slice(0, 3), ['de-DE', 'en-US', 'fr_FR']);
  assert.ok(!systemLocales({ LANG: 'C.UTF-8' }).includes('C'));
});

test('settings saved before languages existed keep English; new installs follow the system', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-lang-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ onboarded: true }));
  assert.equal(new SettingsStore(dir).get().language, 'en');
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-lang-'));
  assert.equal(new SettingsStore(fresh).get().language, 'auto');
  fs.writeFileSync(path.join(fresh, 'settings.json'), JSON.stringify({ onboarded: true, language: 'klingon' }));
  assert.equal(new SettingsStore(fresh).get().language, 'auto');
});

// ── Words ───────────────────────────────────────────────────────────────────

test('Chinese, Japanese and Thai are split into words; spaced scripts split on spaces', () => {
  assert.deepEqual(spokenWords('Wayward，打开微信').map((w) => w.norm)[0], 'wayward');
  assert.ok(spokenWords('打开微信').length >= 2);
  assert.deepEqual(spokenWords("don't stop").map((w) => w.norm), ['dont', 'stop']);
  assert.equal(compact('Hör auf!'), compact('hör auf'));
  // Devanagari vowel signs are kept, so रुको and रका differ.
  assert.notEqual(compact('रुको'), compact('रका'));
});

test('the name wakes Wayward in any language, written as that language writes it', () => {
  setSpokenLanguage('de');
  assert.equal(matchWake('Hallo Wayward, öffne Safari', 'Wayward')?.rest, 'Öffne Safari');
  setSpokenLanguage('zh');
  assert.equal(matchWake('Wayward，打开微信。', 'Wayward')?.rest, '打开微信。');
  assert.equal(matchWake('威沃德，打开Safari', 'Wayward')?.rest, '打开Safari');
  assert.equal(matchWake('泰沃德，打开Safari', 'Wayward')?.rest, '打开Safari', 'one syllable off');
  assert.equal(matchWake('我跟威沃德说了', 'Wayward'), null, 'a mention mid-sentence does not wake');
  setSpokenLanguage('ja');
  assert.equal(matchWake('ウェイワード、Safariを開いて', 'Wayward')?.rest, 'Safariを開いて');
  setSpokenLanguage('ru');
  assert.equal(matchWake('Вейворд, открой Сафари', 'Wayward')?.rest, 'Открой Сафари');
  // A custom name is never swapped for "Wayward"'s spellings.
  assert.equal(matchWake('ウェイワード、開いて', 'Jarvis'), null);
});

test('stop, pause, resume and goodbye in the chosen language', () => {
  const cases: Array<[string, string, ReturnType<typeof controlWord>]> = [
    ['de', 'Stopp!', 'stop'],
    ['de', 'Stopp, stopp.', 'stop'],
    ['de', 'Wayward, hör auf.', 'stop'],
    ['de', 'Mach weiter.', 'resume'],
    ['de', 'Das wars.', 'sleep'],
    ['es', '¡Para!', 'stop'],
    ['fr', 'Arrête !', 'stop'],
    ['pt', 'Pari.', 'stop'],
    ['ru', 'Топ.', 'stop'],
    ['zh', '停下来！', 'stop'],
    ['zh', '暂停', 'pause'],
    ['ja', '止めて！', 'stop'],
    ['ko', '멈춰!', 'stop'],
    ['hi', 'रुको!', 'stop'],
    ['ar', 'توقف.', 'stop'],
    ['de', 'Öffne Safari.', null],
    ['zh', '打开微信', null],
  ];
  for (const [code, text, want] of cases) {
    setSpokenLanguage(code);
    assert.equal(controlWord(text, 'Wayward'), want, `${code}: ${text}`);
  }
  // English still works in every language.
  setSpokenLanguage('ja');
  assert.equal(controlWord('stop', 'Wayward'), 'stop');
  // Another language's words don't count.
  setSpokenLanguage('en');
  assert.equal(controlWord('停下来', 'Wayward'), null);
});

test('stop on the live words and inside long talk, in the chosen language', () => {
  setSpokenLanguage('de');
  assert.ok(liveStop('Stopp', 'Wayward'));
  assert.ok(liveStop('Wayward, stopp', 'Wayward'));
  assert.ok(!liveStop('abbrechen', 'Wayward'), 'cancel waits for the final');
  assert.ok(stopPair('und dann hat er gesagt stopp stopp und ging weiter', 'Wayward'));
  assert.ok(!stopPair('an der nächsten Haltestelle halt', 'Wayward'));
  assert.ok(hasStopWord('nein, stopp'));
  setSpokenLanguage('zh');
  assert.ok(liveStop('停下来', 'Wayward'));
  assert.ok(!liveStop('取消', 'Wayward'));
});

test('unfinished commands and follow-ups in the chosen language', () => {
  setSpokenLanguage('de');
  assert.ok(soundsUnfinished('Schreib Dana eine Mail und'));
  assert.ok(!soundsUnfinished('Öffne Safari'));
  assert.equal(continuation('Öffne Google.', 'und dann suche nach Wetter'), 'Öffne Google und dann suche nach Wetter');
  setSpokenLanguage('zh');
  assert.ok(continuation('打开谷歌', '然后 搜索天气'));
});

test('yes and no to a confirm in the chosen language', () => {
  const req = { verb: 'send', risk: 'irreversible' as const };
  setSpokenLanguage('de');
  assert.ok(plainYes('Ja, mach das.'));
  assert.ok(plainYes('Ja.'));
  assert.ok(!plainYes('Ja, aber erst morgen.'));
  assert.equal(voiceApproval('Nein, warte.', req), false);
  assert.equal(voiceApproval('Ja, senden.', req), true, 'the verb as the risk list knows it');
  assert.equal(voiceApproval('Ja.', req), null, 'a plain yes needs Wayward to have asked aloud');
  assert.equal(voiceApproval('Ja.', { verb: 'archive', risk: 'notable' }), true);
  setSpokenLanguage('zh');
  assert.ok(plainYes('好的。'));
  assert.equal(voiceApproval('不要', req), false);
  setSpokenLanguage('ja');
  assert.ok(plainYes('はい、お願いします。'));
  setSpokenLanguage('en');
  assert.ok(!plainYes('Ja, mach das.'));
  assert.ok(plainYes('yes do it'));
});

// ── The pilot ───────────────────────────────────────────────────────────────

test('the pilot is told the language only when it is not English', () => {
  const base = { request: 'Öffne Safari', now: new Date(0), runningApps: [], memory: null, observation: '(obs)' };
  assert.ok(!firstUserMessage(base).includes('The user speaks'));
  const de = firstUserMessage({ ...base, language: 'German' });
  assert.match(de, /The user speaks German: write your > notes and the text of ask, done and fail in the language of the request/);
  assert.ok(de.indexOf('The user speaks') < de.indexOf('(obs)'), 'before the observation, in the warmed prefix');
  assert.match(firstUserMessage({ ...base, language: 'German', overheard: true }), /done "not for me", in English, exactly/);
});

// ── Safety ──────────────────────────────────────────────────────────────────

test('risk words match inside Chinese, Japanese and Korean labels, and as words elsewhere', () => {
  const irreversible = (label: string) => matchRiskWord(label, IRREVERSIBLE_WORDS)?.verb ?? null;
  assert.equal(irreversible('メールを送信'), 'send');
  assert.equal(irreversible('立即购买'), 'buy');
  assert.equal(irreversible('삭제하기'), 'delete');
  assert.equal(irreversible('Отправить'), 'send');
  assert.equal(irreversible('Gönder'), 'send');
  assert.equal(irreversible('إرسال'), 'send');
  assert.equal(irreversible('भेजें'), 'send');
  assert.equal(irreversible('Xóa'), 'delete');
  assert.equal(irreversible('Wyślij wiadomość'), 'send');
  assert.equal(irreversible('Usuń'), 'delete');
  assert.equal(matchRiskWord('Выйти из аккаунта', NOTABLE_WORDS)?.verb, 'quit');
  // Not risky.
  for (const label of ['Meet at 3', 'Terima kasih', 'Pesan baru', 'เปิด', 'Open', 'Сохранить', 'Accept cookies?']) assert.equal(irreversible(label), null, label);
});
