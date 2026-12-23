// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Hotwords: biasing recognition toward names the user is likely to say
 * (contacts, app names, "Wayward").
 *
 * Two layers, both deterministic:
 *
 * 1. Native contextual biasing in sherpa-onnx. sherpa-onnx-node 2.x accepts
 *    hotwords per stream (`recognizer.createStream(hotwords)`) and applies
 *    them for transducers decoded with `modified_beam_search`, which includes
 *    `nemo_transducer` (Parakeet TDT). Phrases must be given as sequences of
 *    tokens from tokens.txt because Parakeet ships no BPE model, so
 *    `encodeHotwords` segments each word into the fewest vocabulary pieces.
 *
 * 2. A light post-correction (`correctHotwords`): a transcript word within a
 *    small edit distance of a hotword is replaced by the hotword. It catches
 *    near misses the biasing did not ("wayword" -> "Wayward").
 */

/** Word-start marker used by SentencePiece vocabularies. */
const WORD_START = '▁';

/** Parse sherpa-onnx tokens.txt (`<piece> <id>` per line). */
export function parseTokens(text: string): Map<string, number> {
  const vocab = new Map<string, number>();
  for (const line of text.split('\n')) {
    const trimmed = line.replace(/\r$/, '');
    const at = trimmed.lastIndexOf(' ');
    if (at <= 0) continue;
    const id = Number(trimmed.slice(at + 1));
    if (Number.isInteger(id)) vocab.set(trimmed.slice(0, at), id);
  }
  return vocab;
}

/**
 * Segment one word into vocabulary pieces: the fewest pieces, ties broken by
 * the lowest summed id (earlier merges are more frequent). Null when the word
 * cannot be spelled with the vocabulary.
 */
export function encodeWord(word: string, vocab: Map<string, number>): string[] | null {
  const s = WORD_START + word;
  const n = s.length;
  const best: Array<{ pieces: string[]; cost: number } | null> = new Array(n + 1).fill(null);
  best[0] = { pieces: [], cost: 0 };
  for (let i = 0; i < n; i += 1) {
    const from = best[i];
    if (!from) continue;
    for (let j = i + 1; j <= n; j += 1) {
      const piece = s.slice(i, j);
      const id = vocab.get(piece);
      if (id === undefined || piece === '<unk>' || piece === '<blk>') continue;
      const candidate = { pieces: [...from.pieces, piece], cost: from.cost + id };
      const current = best[j];
      if (
        !current ||
        candidate.pieces.length < current.pieces.length ||
        (candidate.pieces.length === current.pieces.length && candidate.cost < current.cost)
      ) {
        best[j] = candidate;
      }
    }
  }
  return best[n]?.pieces ?? null;
}

/** A phrase as space-separated tokens, or null if any word cannot be spelled. */
export function encodePhrase(phrase: string, vocab: Map<string, number>): string | null {
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const out: string[] = [];
  for (const word of words) {
    const pieces = encodeWord(word, vocab);
    if (!pieces) return null;
    out.push(...pieces);
  }
  return out.join(' ');
}

/** Clean, dedupe and bound a hotword list (stable order). */
export function normalizeHotwords(hotwords: readonly string[] | undefined, max = 200): string[] {
  if (!hotwords?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of hotwords) {
    // '/' separates phrases and ':' starts a score in sherpa's syntax.
    const phrase = String(raw ?? '').replace(/[/:\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64);
    if (!phrase) continue;
    const key = phrase.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(phrase);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The hotwords argument for `createStream`: each phrase in the casings the
 * model is likely to emit (as given, lower case, capitalized), as token
 * sequences joined with '/'. Empty string when nothing could be encoded.
 */
export function encodeHotwords(hotwords: readonly string[], vocab: Map<string, number>): string {
  const phrases = new Set<string>();
  for (const phrase of normalizeHotwords(hotwords)) {
    const lower = phrase.toLowerCase();
    const capitalized = lower.replace(/(^|\s)(\p{L})/gu, (_m, space: string, ch: string) => space + ch.toUpperCase());
    for (const variant of [phrase, lower, capitalized]) {
      const encoded = encodePhrase(variant, vocab);
      if (encoded) phrases.add(encoded);
    }
  }
  return [...phrases].join('/');
}

// ── Post-correction ─────────────────────────────────────────────────────────

/** Damerau-Levenshtein (optimal string alignment) distance, capped at `max + 1`. */
export function editDistance(a: string, b: string, max = Number.POSITIVE_INFINITY): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i += 1) d[i][0] = i;
  for (let j = 0; j < cols; j += 1) d[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    let rowMin = Number.POSITIVE_INFINITY;
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2][j - 2] + 1);
      d[i][j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

/** How far a transcript word may be from a hotword of this many letters. */
export function allowedDistance(letters: number): number {
  if (letters < 4) return 0;
  if (letters < 6) return 1;
  return 2;
}

interface Candidate {
  /** Hotword as the user gave it. */
  text: string;
  /** Lower-case, letters and digits only, words joined by single spaces. */
  key: string;
  words: number;
  letters: number;
}

const normalizeKey = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Replace transcript words (or runs of up to three words, for multi-word
 * hotwords) that are within edit distance of a hotword. Only hotwords of four
 * or more letters take part; up to five letters allow distance 1, longer ones
 * distance 2 (the cap of 2 from the plan). The first letter must match, which
 * keeps "help" from turning into "kelp". Common words are never rewritten into
 * a hotword unless the match is exact apart from case and punctuation.
 */
export function correctHotwords(text: string, hotwords: readonly string[] | undefined): string {
  const list = normalizeHotwords(hotwords);
  if (!list.length || !text.trim()) return text;
  const candidates: Candidate[] = [];
  for (const hw of list) {
    const key = normalizeKey(hw);
    const letters = key.replace(/\s/g, '').length;
    if (letters < 4) continue;
    candidates.push({ text: hw, key, words: key.split(' ').length, letters });
  }
  if (!candidates.length) return text;
  const maxWords = Math.min(3, Math.max(...candidates.map((c) => c.words)));

  // Tokens: words with their trailing punctuation and spacing preserved.
  const parts = text.match(/\S+\s*/g) ?? [];
  const out: string[] = [];
  let i = 0;
  while (i < parts.length) {
    let replaced = false;
    for (let span = Math.min(maxWords, parts.length - i); span >= 1 && !replaced; span -= 1) {
      const chunk = parts.slice(i, i + span).join('');
      const core = chunk.trim();
      const lead = core.match(/^[^\p{L}\p{N}]*/u)?.[0] ?? '';
      const trail = core.match(/[^\p{L}\p{N}]*$/u)?.[0] ?? '';
      const key = normalizeKey(core);
      if (!key) continue;
      let best: { candidate: Candidate; distance: number } | null = null;
      for (const candidate of candidates) {
        if (candidate.words !== span) continue;
        if (key === candidate.key) {
          best = { candidate, distance: 0 };
          break;
        }
        if (key[0] !== candidate.key[0]) continue;
        if (span === 1 && COMMON_WORDS.has(key)) continue;
        const limit = allowedDistance(candidate.letters);
        const distance = editDistance(key, candidate.key, limit);
        if (distance <= limit && (!best || distance < best.distance)) best = { candidate, distance };
      }
      if (best) {
        const spacing = chunk.match(/\s*$/)?.[0] ?? '';
        // Keep the transcript's own casing when it was already the hotword.
        const word = best.distance === 0 ? core.slice(lead.length, core.length - trail.length) : best.candidate.text;
        out.push(lead + word + trail + spacing);
        i += span;
        replaced = true;
      }
    }
    if (!replaced) {
      out.push(parts[i]);
      i += 1;
    }
  }
  return out.join('');
}

/**
 * Frequent English words that are never rewritten into a hotword (a contact
 * called "Thea" must not eat every "then"). Small on purpose.
 */
const COMMON_WORDS = new Set(
  (
    'about above after again also always another back been before being below between both bring ' +
    'call came cancel close come could delete does done down each even every find first from ' +
    'give going good have help here home into just keep know last like look made make many more ' +
    'most move much must name never next note only open other over page please read reply right ' +
    'said same save search send should show some start still stop such take tell than that their ' +
    'them then there these they thing think this those through time today type under until very ' +
    'want were what when where which while will window with word work would write year your ' +
    // Ordinary words one letter from a common app name ("folder" is not Finder).
    'folder folders finder message messages mail note notes photo photos music news books maps ' +
    'clock weather reminder reminders calendar contacts preview pages numbers safari terminal settings ' +
    'files file friend friends final fine store stores'
  ).split(' '),
);

/**
 * Qwen3-ASR reads hotwords as plain words in its prompt, so every one costs
 * decode time on every utterance (24 made a 1.7 s command ~40% slower on 2
 * cores): the wake word and the first few names only. Commas separate them,
 * so a name with a comma is dropped.
 */
export const QWEN3_MAX_HOTWORDS = 8;

export function qwen3Hotwords(hotwords: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of hotwords) {
    const word = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!word || word.length > 40 || /[,，]/.test(word) || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    out.push(word);
    if (out.length >= QWEN3_MAX_HOTWORDS) break;
  }
  return out.join(',');
}
