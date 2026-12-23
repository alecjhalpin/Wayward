// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  allowedDistance,
  correctHotwords,
  editDistance,
  encodeHotwords,
  encodePhrase,
  encodeWord,
  normalizeHotwords,
  parseTokens,
  qwen3Hotwords,
  QWEN3_MAX_HOTWORDS,
} from '../src/hotwords.ts';
import { minnowDictationDir } from '../src/models.ts';
import path from 'node:path';

// Keep the original token segmentation fixture independent of the default wake word.
const vocab = parseTokens(['<unk> 0', '▁k 1', 'el 2', 'p 3', 'ie 4', '▁kel 5', 'e 6', 'i 7', 'l 8', '▁K 9', '▁ 10', 'k 11', '<blk> 12'].join('\n'));

test('tokens.txt parses into piece -> id', () => {
  assert.equal(vocab.get('▁k'), 1);
  assert.equal(vocab.get('<blk>'), 12);
});

test('a word is spelled with the fewest pieces, ties to lower ids', () => {
  assert.deepEqual(encodeWord('kelpie', vocab), ['▁kel', 'p', 'ie']);
  assert.deepEqual(encodeWord('Kelpie', vocab), ['▁K', 'el', 'p', 'ie']);
  assert.equal(encodeWord('xyz', vocab), null);
  assert.equal(encodePhrase('kelpie kelpie', vocab), '▁kel p ie ▁kel p ie');
});

test('hotwords encode in several casings, joined by slashes', () => {
  assert.equal(encodeHotwords(['Kelpie'], vocab), '▁K el p ie/▁kel p ie');
  assert.equal(encodeHotwords(['zzz'], vocab), '');
});

test('hotword lists are cleaned: separators removed, duplicates dropped', () => {
  assert.deepEqual(normalizeHotwords([' Kelpie ', 'kelpie', 'a/b', 'x:2', '', 'Grimm’s  Bluff']), ['Kelpie', 'a b', 'x 2', 'Grimm’s Bluff']);
});

test('the real Parakeet vocabulary spells names', { skip: !fs.existsSync(path.join(minnowDictationDir(), 'tokens.txt')) }, () => {
  const real = parseTokens(fs.readFileSync(path.join(minnowDictationDir(), 'tokens.txt'), 'utf8'));
  assert.equal(encodePhrase('kelpie', real), '▁k el p ie');
  assert.ok(encodeHotwords(['Saoirse', "Grimm's Bluff"], real).split('/').length >= 2);
});

test('edit distance counts transpositions as one', () => {
  assert.equal(editDistance('kelpy', 'kelpie'), 2);
  assert.equal(editDistance('teh', 'the'), 1);
  assert.equal(editDistance('abc', 'abc'), 0);
  assert.equal(editDistance('a', 'abcdef', 2), 3, 'capped');
});

test('allowed distance grows with length', () => {
  assert.deepEqual([3, 4, 5, 6, 10].map(allowedDistance), [0, 1, 1, 2, 2]);
});

test('near misses become the hotword, keeping punctuation', () => {
  assert.equal(correctHotwords('Search for kelpy dogs.', ['Kelpie']), 'Search for Kelpie dogs.');
  assert.equal(correctHotwords('Open Zinfendel.', ['Zinfandel']), 'Open Zinfandel.');
  assert.equal(correctHotwords('Message the grims bluff team', ["Grimm's Bluff"]), "Message the Grimm's Bluff team");
});

test('exact matches keep the transcript casing', () => {
  assert.equal(correctHotwords('wayward, open mail', ['Wayward']), 'wayward, open mail');
});

test('short hotwords, other first letters and common words are left alone', () => {
  assert.equal(correctHotwords('call Ana now', ['Ann']), 'call Ana now');
  assert.equal(correctHotwords('please help me', ['Kelp']), 'please help me');
  assert.equal(correctHotwords('then open it', ['Thea']), 'then open it');
  assert.equal(correctHotwords('ship it', ['Kelpie']), 'ship it');
  assert.equal(correctHotwords('', ['Kelpie']), '');
  assert.equal(correctHotwords('kelpy', []), 'kelpy');
});

test('Qwen3-ASR hotwords: plain words, comma-separated, deduplicated and capped', () => {
  assert.equal(qwen3Hotwords(['Wayward', 'Safari', 'wayward', '  Visual  Studio Code ', 'A, B', '']), 'Wayward,Safari,Visual Studio Code');
  const many = Array.from({ length: 100 }, (_, i) => `App${i}`);
  assert.equal(qwen3Hotwords(many).split(',').length, QWEN3_MAX_HOTWORDS);
});
