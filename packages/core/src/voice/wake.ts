// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Wake word matching on transcripts.
 *
 * Wayward keeps the mic on and answers when an utterance starts with its name
 * ("Wayward, open Safari", "Hey Wayward … what's on my calendar"). There is no
 * separate keyword-spotting model: the dictation model already transcribes
 * every utterance the VAD hears, and the name is a recognition hotword, so the
 * transcript is the signal. Matching is fuzzy because a made-up name comes back
 * in many spellings ("wayword", "way ward", "waywrd").
 *
 * The name must open the utterance (after at most a greeting and a filler), so
 * a sentence that merely mentions Wayward in the middle never wakes it.
 */

import { nameVariants, normalize as normalizeWord, spoken, spokenWords, type SpokenWord } from './lang.ts';

const GREETINGS = new Set(['hey', 'hi', 'hay', 'ok', 'okay', 'yo', 'hello', 'oi', 'a', 'eh']);
const FILLERS = new Set(['um', 'uh', 'er', 'erm', 'so', 'oh', 'well', 'and']);

export interface WakeMatch {
  /** The words after the wake phrase, as transcribed ("open Safari"). */
  rest: string;
}

type Word = SpokenWord;

/** Words of a transcript; Chinese, Japanese and Thai are split by the system's word segmenter. */
const words = spokenWords;

export const normalize = normalizeWord;

const isGreeting = (w: string): boolean => GREETINGS.has(w) || spoken().words.greet.has(w);
const isFiller = (w: string): boolean => FILLERS.has(w) || spoken().words.fillers.has(w);

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** How many edits a heard word may differ from a name word by. */
function allowance(len: number): number {
  if (len <= 3) return 0;
  if (len <= 6) return 1;
  return 2;
}

/** Rough sound-alike folding so "wayword"/"wayward"/"waywrd" and "c"/"k" meet. */
function fold(s: string): string {
  return s
    .replace(/ph/g, 'f')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c|q/g, 'k')
    .replace(/(ie|ee|ey|y|i|e)$/g, 'i')
    .replace(/(.)\1+/g, '$1');
}

/** Han, kana and Hangul: each character carries a syllable, so one wrong one in three is a near miss ("泰沃德"). */
const SYLLABIC = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Edit distance after folding, or null when too far to count as the name. */
function distance(heard: string, want: string): number | null {
  if (heard === want) return 0;
  if (SYLLABIC.test(want)) {
    const d = editDistance(heard, want);
    return want.length >= 3 && d <= 1 ? d : null;
  }
  const a = fold(heard);
  const b = fold(want);
  if (a === b) return 0;
  const d = editDistance(a, b);
  return d <= allowance(b.length) ? d : null;
}

/** The name's words, without a leading greeting the user typed ("Hey Jarvis" → ["jarvis"]). */
export function wakeWords(wakeWord: string): string[] {
  const ws = words(wakeWord).map((w) => w.norm);
  while (ws.length > 1 && isGreeting(ws[0])) ws.shift();
  // A name written without spaces ("威沃德") is one word, however the segmenter splits it.
  if (ws.length > 1 && ws.every((w) => SYLLABIC.test(w))) return [ws.join('')];
  return ws;
}

/** True when `w` is heard for a one-word name, or how the chosen language writes it ("ウェイワード"). */
function isNameWord(w: string, name?: string): boolean {
  if (!name) return false;
  return nameVariants(name).some((variant) => {
    const ws = wakeWords(variant);
    return ws.length === 1 && distance(w, ws[0]) !== null;
  });
}

/**
 * Tries to match `name` (normalized words) at word index `i`, allowing one
 * name word to arrive split in two ("way ward"). Returns the index after it.
 */
function matchAt(ws: Word[], i: number, name: string[]): number | null {
  let k = i;
  for (const part of name) {
    if (k >= ws.length) return null;
    if (SYLLABIC.test(part)) {
      // Written without spaces, the segmenter may split the name ("威沃 德"): join up to its length in words.
      let joined = '';
      let end: number | null = null;
      for (let j = k; j < ws.length && joined.length < part.length + 1; j += 1) {
        joined += ws[j].norm;
        if (distance(joined, part) !== null) end = j + 1;
      }
      if (end === null) return null;
      k = end;
      continue;
    }
    const one = distance(ws[k].norm, part);
    const two = k + 1 < ws.length ? distance(ws[k].norm + ws[k + 1].norm, part) : null;
    // "way ward": the joined pair is closer than "way" alone.
    const fragment = k + 1 < ws.length && ws[k + 1].norm.length <= 2;
    if (two !== null && (one === null || two < one || (two === one && fragment))) k += 2;
    else if (one !== null) k += 1;
    else return null;
  }
  return k;
}

export function matchWake(text: string, wakeWord: string): WakeMatch | null {
  const ws = words(text);
  // Skip at most one filler and one greeting before the name: "uh, hey Wayward".
  const starts = [0];
  let i = 0;
  if (i < ws.length && isFiller(ws[i].norm)) starts.push(++i);
  if (i < ws.length && isGreeting(ws[i].norm)) starts.push(++i);
  for (const variant of nameVariants(wakeWord)) {
    const name = wakeWords(variant);
    if (!name.length) continue;
    for (const start of starts) {
      const end = matchAt(ws, start, name);
      if (end === null) continue;
      // The rest of the text as written (Chinese and Japanese have no spaces to rebuild it from).
      const rest = text
        .slice(ws[end - 1].end)
        .replace(/^[\s\p{P}\p{S}]+/u, '')
        .replace(/\s+/g, ' ')
        .trim();
      return { rest: rest ? rest[0].toUpperCase() + rest.slice(1) : '' };
    }
  }
  return null;
}

/**
 * True once an utterance has clearly started with something other than the
 * name, so later partials of it need not be checked.
 */
export function clearlyNotWake(text: string, wakeWord: string): boolean {
  const name = wakeWords(wakeWord);
  const ws = words(text);
  return ws.length >= name.length + 3 && !matchWake(text, wakeWord);
}

const DANGLING = new Set([
  'and', 'or', 'but', 'so', 'then', 'to', 'the', 'a', 'an', 'of', 'for', 'with', 'in', 'on', 'at', 'from', 'my', 'your',
  'that', 'this', 'about', 'into', 'um', 'uh', 'er', 'like', 'is', 'are', 'please', 'also', 'if', 'because', 'by', 'as',
]);

/** The command so far ends mid-thought ("email Dana that"), so wait longer before sending. */
export function soundsUnfinished(text: string): boolean {
  const last = words(text).at(-1)?.norm ?? '';
  return DANGLING.has(last) || spoken().words.dangling.has(last) || /[,;:、，-]\s*$/.test(text.trim());
}

/** A word heard for "stop": the word itself, or a lone mishearing of it. */
function stopWord(w: string): boolean {
  if (w === 'stop') return true;
  // One letter or a clipped onset away ("Stock.", "Stopp", "Shop", "top"): no
  // single word like that is a task, and erring toward stop is the safe side.
  if (/^(stock|stocks|stomp|stops|stopped|stopping|stuck|top|stoppe)$/.test(w)) return true;
  return /^s\w{2,4}$/.test(w) && editDistance(w, 'stop') === 1 && !/^(stay|step|show|save|send|scan|sort|skip|stab)$/.test(w);
}

/** Words that may come around a spoken "stop" without making it something else: "no, stop", "okay stop it". */
const STOP_LEAD = new Set(['no', 'ok', 'okay', 'hey', 'oh', 'um', 'uh', 'wait', 'please', 'just']);
const STOP_TAIL = new Set(['it', 'that', 'now', 'please', 'right', 'there']);

/**
 * Spoken control words: acted on at once, and allowed while a task is running.
 * `name` (the wake word) may open or close a stop ("Wayward, stop", "stop Wayward").
 */
export function controlWord(text: string, name?: string): 'stop' | 'pause' | 'resume' | 'sleep' | null {
  const t = words(text).map((w) => w.norm).join(' ');
  // End the conversation (not the task): back to answering only to the name.
  if (/^(ok |okay |alright |thanks |thank you )?(stop listening|you can stop listening|thats all|that is all|thats it|that will be all|thatll be all|im done|we re done|were done|go to sleep|goodbye|good bye|bye|bye bye|see you|thanks|thank you|thank you very much|thanks a lot|cheers)( for now| thanks| thank you)?$/.test(t)) return 'sleep';
  if (/^(stop|cancel|abort|halt|never ?mind|forget it|quit it)( it| that| now| please)*$/.test(t)) return 'stop';
  if (/^(pause|hold on|wait|hang on)( a (sec|second|moment|minute))?( please)?$/.test(t)) return 'pause';
  if (/^(resume|continue|go on|keep going|carry on|go ahead)( please)?$/.test(t)) return 'resume';
  if (isStop(t, name)) return 'stop';
  return spokenControl(text, name);
}

/**
 * The chosen language's control words: the whole utterance is one of its
 * phrases, perhaps with the name before or after it and said twice
 * ("stopp, stopp", "Wayward, 停下来").
 */
function spokenControl(text: string, name?: string): 'stop' | 'pause' | 'resume' | 'sleep' | null {
  const { sets } = spoken();
  if (!sets.stop.size) return null;
  let ws = words(text).map((w) => w.norm);
  while (ws.length > 1 && isNameWord(ws[0], name)) ws = ws.slice(1);
  while (ws.length > 1 && isNameWord(ws.at(-1)!, name)) ws = ws.slice(0, -1);
  if (!ws.length || ws.length > 8) return null;
  const whole = ws.join('');
  const half = ws.length % 2 === 0 ? ws.slice(0, ws.length / 2).join('') : null;
  const once = half !== null && half + half === whole ? half : whole;
  if (sets.sleep.has(once)) return 'sleep';
  if (sets.stop.has(once)) return 'stop';
  if (sets.pause.has(once)) return 'pause';
  if (sets.resume.has(once)) return 'resume';
  // One word a letter away from a stop word of four or more ("Pari" for "pare",
  // "Топ" for "стоп"): as with English, erring toward stop is the safe side.
  if (ws.length === 1 && [...sets.stop].some((w) => [...w].length >= 4 && Math.abs(w.length - once.length) <= 1 && editDistance(once, w) === 1)) return 'stop';
  return null;
}

/** The utterance says "stop" (in English or the chosen language), not only "cancel" or "no". */
export function hasStopWord(text: string): boolean {
  if (/\bstop\b/i.test(text)) return true;
  const stops = spoken().sets.stop;
  if (!stops.size) return false;
  const ws = words(text).map((w) => w.norm);
  // A stop phrase of one or two words anywhere in it.
  return ws.some((w, i) => stops.has(w) || (i > 0 && stops.has(ws[i - 1] + w)));
}

/**
 * "Stop" said the way people say it to a machine that keeps going: repeated
 * ("stop, stop"), with a lead-in ("no, stop", "okay stop it") or with the
 * name ("stop Wayward"); or one word misheard for it ("Stock.").
 */
function isStop(t: string, name?: string): boolean {
  let ws = t.split(' ').filter(Boolean);
  if (!ws.length || ws.length > 6) return false;
  const isName = (w: string) => isNameWord(w, name);
  while (ws.length > 1 && (STOP_LEAD.has(ws[0]) || isName(ws[0]))) ws = ws.slice(1);
  while (ws.length > 1 && (STOP_TAIL.has(ws.at(-1)!) || isName(ws.at(-1)!))) ws = ws.slice(0, -1);
  if (ws.length === 1) return stopWord(ws[0]);
  // Repeated: every word is "stop" (one of them may be misheard).
  return ws.length <= 4 && ws.filter((w) => w === 'stop').length >= 1 && ws.every(stopWord);
}

const LIVE_STOP_EXTRA = new Set(['no', 'ok', 'okay', 'hey', 'oh', 'wait', 'please', 'just', 'it', 'now', 'right']);

/**
 * "Stop" in the live words of an utterance (a partial), where acting early
 * must not misfire: only the word itself ("stop", "no, stop", "okay stop it",
 * "Wayward, stop"), never a mishearing ("shop") or "cancel", which a partial
 * often turns out to be the start of something else ("cancel my 3 pm").
 */
export function liveStop(text: string, name?: string): boolean {
  const ws = words(text).map((w) => w.norm);
  if (!ws.length || ws.length > 6) return false;
  const isName = (w: string) => isNameWord(w, name);
  if (ws.includes('stop') && ws.every((w) => w === 'stop' || LIVE_STOP_EXTRA.has(w) || isName(w))) return true;
  // The chosen language's own stop phrases, said alone (with the name, or twice).
  return spokenControl(text, name) === 'stop' && !ws.some((w) => CANCELS.has(w));
}

/**
 * A long utterance (often someone else talking, or a TV) with an unmistakable
 * stop in it: "stop, stop" or "Wayward, stop" / "stop, Wayward", anywhere, since
 * the other talker's words keep coming after it. One "stop" in a sentence
 * ("… at the next stop") doesn't count.
 */
export function stopPair(text: string, name?: string): boolean {
  const ws = words(text).map((w) => w.norm);
  const isName = (w: string) => isNameWord(w, name);
  // The chosen language's one-word stops count like "stop" ("stopp stopp", "停 停").
  const stops = spoken().sets.stop;
  const isStopWord = (w: string) => w === 'stop' || (stops.has(w) && !CANCELS.has(w));
  for (let i = 1; i < ws.length; i += 1) {
    const prev = ws[i - 1];
    const cur = ws[i];
    if (isStopWord(cur) && (isStopWord(prev) || isName(prev))) return true;
    if (isStopWord(prev) && isName(cur)) return true;
  }
  return false;
}

/** Words that cancel rather than stop: in a live partial, often the start of something else ("cancel my 3 pm"). */
const CANCELS = new Set(['cancel', 'abbrechen', 'annuler', 'annule', 'cancelar', 'cancela', 'annulla', 'anuluj', 'iptal', 'отмена', 'отмени', '取消', 'キャンセル', '취소']);

/**
 * One word that is no command: not a control word and not something the
 * caller can act on alone (`actionable`, e.g. the fast path). In a
 * conversation, where no name is needed, such a word is noise or the room.
 */
export function strayWord(text: string, actionable: (text: string) => boolean = () => false): boolean {
  return words(text).length === 1 && !controlWord(text) && !actionable(text);
}

const JOINERS = /^(and|and then|then|also|plus|and also|after that)\b[\s,]*/i;

/**
 * `rest` carries on `first` ("and open it" after "Go to Google."): the whole
 * sentence, "Go to Google and open it". Null when `rest` starts afresh.
 */
export function continuation(first: string, rest: string): string | null {
  const r = rest.trim();
  const ws = words(r);
  const joined = JOINERS.test(r) || (!!ws.length && spoken().words.joiners.has(ws[0].norm));
  if (!joined || ws.length < 2) return null;
  const head = first.trim().replace(/[.!?…]+$/, '');
  if (!head) return null;
  const tail = r.replace(/^\p{Lu}(?=\p{Ll})/u, (c) => c.toLowerCase());
  return `${head} ${tail}`;
}
