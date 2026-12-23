// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LANGUAGES } from '@wayward/protocol';

import { directionOf, setUiLanguage, t, tn, uiLanguage } from '../src/shared/i18n.ts';
import { catalogFor, TRANSLATED_LANGUAGES } from '../src/shared/locales/index.ts';
import { matchPractice, practicePhrase } from '../src/shared/practice.ts';
// @ts-expect-error: plain ESM script
import { allKeys } from '../../../scripts/i18n.mjs';

const placeholders = (s: string): string => [...s.matchAll(/\{\d+\}/g)].map((m) => m[0]).sort().join('');

test('t falls back to English and fills placeholders', () => {
  setUiLanguage(null);
  assert.equal(t('Wayward {0} is up to date', '0.2.0'), 'Wayward 0.2.0 is up to date');
  assert.equal(tn(1, '{0} step', '{0} steps'), '1 step');
  assert.equal(tn(3, '{0} step', '{0} steps'), '3 steps');
  setUiLanguage({ lang: 'de', dir: 'ltr', messages: { 'Wayward {0} is up to date': 'Wayward {0} ist aktuell', '{0} steps': '{0} Schritte' } });
  assert.equal(t('Wayward {0} is up to date', '0.2.0'), 'Wayward 0.2.0 ist aktuell');
  assert.equal(tn(3, '{0} step', '{0} steps'), '3 Schritte');
  assert.equal(tn(1, '{0} step', '{0} steps'), '1 step');
  assert.equal(t('Not in the catalog'), 'Not in the catalog');
  setUiLanguage(null);
  assert.equal(uiLanguage().lang, 'en');
});

test('Arabic and Persian read right to left', () => {
  assert.equal(directionOf('ar'), 'rtl');
  assert.equal(directionOf('fa'), 'rtl');
  assert.equal(directionOf('de'), 'ltr');
});

test('every catalog is for a listed language and keeps each string’s placeholders', async () => {
  const keys: Map<string, string> = await allKeys();
  const codes = new Set(LANGUAGES.map((l) => l.code));
  for (const lang of TRANSLATED_LANGUAGES) {
    assert.ok(codes.has(lang), `${lang} is a Wayward language`);
    const messages = catalogFor(lang)!;
    for (const [source, text] of Object.entries(messages)) {
      assert.ok(keys.has(source), `${lang}: "${source}" is not in the app any more`);
      assert.equal(placeholders(text), placeholders(source), `${lang}: "${source}" → "${text}"`);
      assert.ok(text.trim(), `${lang}: "${source}" is empty`);
    }
  }
});

test('the practice line follows the app language, and the app name alone matches in another language', () => {
  setUiLanguage({ lang: 'de', dir: 'ltr', messages: { 'open {0} and type hello from Wayward': 'öffne {0} und schreib hallo von Wayward' } });
  assert.match(practicePhrase('Wayward'), /^Wayward, öffne (TextEdit|Notepad) und schreib hallo von Wayward$/);
  assert.equal(matchPractice(process.platform === 'win32' ? 'öffne Notepad' : 'öffne TextEdit'), 'match');
  setUiLanguage(null);
  assert.equal(matchPractice('TextEdit bitte'), 'other');
});
