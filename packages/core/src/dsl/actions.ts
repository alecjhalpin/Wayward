// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Wayward's action language (PLAN §5.4): one action per line, token-cheap,
 * grammar-constrained at decode time so the pilot can never emit a malformed
 * action. A turn is an optional one-line intent note followed by 1–4 actions:
 *
 *   > Open Finder's Desktop
 *   open_app "Finder"
 *   key cmd+shift+d
 */

import { currentOS, windowsCombo, type OS } from '../platform.ts';

export type Action =
  | { kind: 'press'; id: number }
  | { kind: 'set'; id: number; text: string }
  | { kind: 'type'; text: string }
  | { kind: 'key'; combo: string; repeat: number }
  | { kind: 'menu'; path: string[] }
  | { kind: 'select'; id: number; start: number; end: number }
  | { kind: 'context'; id: number }
  | { kind: 'click_target'; description: string }
  | { kind: 'click_point'; x: number; y: number; button: 'left' | 'right'; count: number }
  | { kind: 'scroll'; id: number | null; direction: 'up' | 'down' | 'left' | 'right'; amount: number }
  | { kind: 'drag'; from: number; to: number }
  | { kind: 'find'; query: string }
  | { kind: 'open_app'; app: string }
  | { kind: 'open_url'; url: string }
  | { kind: 'script'; id: string; params: Record<string, string> }
  | { kind: 'shortcut'; name: string }
  | { kind: 'wait'; ms: number }
  | { kind: 'look' }
  | { kind: 'ask'; question: string }
  | { kind: 'done'; summary: string }
  | { kind: 'fail'; reason: string };

export type ActionKind = Action['kind'];

export const TERMINAL_KINDS: ReadonlySet<ActionKind> = new Set(['ask', 'done', 'fail']);
/** Actions that only gather information; they never change the UI. */
export const OBSERVING_KINDS: ReadonlySet<ActionKind> = new Set(['find', 'look', 'wait']);
export const MAX_ACTIONS_PER_TURN = 4;
/** Every verb parseAction knows. A reply line starting with one of these must parse. */
export const ACTION_VERBS: ReadonlySet<string> = new Set([
  'press', 'context', 'set', 'type', 'key', 'menu', 'select', 'click', 'rightclick', 'doubleclick', 'scroll', 'drag',
  'find', 'open_app', 'open_url', 'script', 'shortcut', 'wait', 'look', 'ask', 'done', 'fail',
]);

export interface Turn {
  note: string | null;
  actions: Action[];
  /** Action lines past the per-turn limit, not run (the pilot is told). */
  dropped?: string[];
}

export class ParseError extends Error {
  line: string;
  constructor(message: string, line: string) {
    super(message);
    this.name = 'ParseError';
    this.line = line;
  }
}

// ── Strings ─────────────────────────────────────────────────────────────────

export function quote(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

/** Reads a double-quoted string starting at `src[i] === '"'`. Returns [value, nextIndex]. */
function readString(src: string, i: number, line: string): [string, number] {
  if (src[i] !== '"') throw new ParseError('expected a quoted string', line);
  let out = '';
  i += 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1];
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === undefined) throw new ParseError('dangling escape', line);
      else out += next;
      i += 2;
      continue;
    }
    if (ch === '"') return [out, i + 1];
    out += ch;
    i += 1;
  }
  throw new ParseError('unterminated string', line);
}

function skipSpaces(src: string, i: number): number {
  while (src[i] === ' ' || src[i] === '\t') i += 1;
  return i;
}

function readId(token: string | undefined, line: string): number {
  const m = /^#(\d{1,7})$/.exec(token ?? '');
  if (!m) throw new ParseError(`expected an element id like #12, got ${token ?? 'nothing'}`, line);
  return Number(m[1]);
}

const KEY_NAMES = new Set([
  'return', 'enter', 'tab', 'space', 'escape', 'esc', 'delete', 'backspace', 'forwarddelete',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  ...Array.from({ length: 20 }, (_, n) => `f${n + 1}`),
]);
const MODIFIERS = new Set(['cmd', 'shift', 'alt', 'option', 'ctrl', 'control', 'fn']);

/** Normalizes "Cmd+Shift+4" → "cmd+shift+4"; throws on nonsense. */
export function normalizeCombo(combo: string, line = combo, os: OS = currentOS()): string {
  const parts = combo.toLowerCase().split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new ParseError('empty key combo', line);
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1).map((m) => (m === 'option' ? 'alt' : m === 'control' ? 'ctrl' : m));
  for (const m of mods) if (!MODIFIERS.has(m) && !(os === 'win32' && m === 'win')) throw new ParseError(`unknown modifier "${m}"`, line);
  const normalizedKey = key === 'esc' ? 'escape' : key === 'backspace' ? 'delete' : key === 'enter' ? 'return' : key;
  if (!KEY_NAMES.has(normalizedKey) && [...normalizedKey].length !== 1) throw new ParseError(`unknown key "${key}"`, line);
  const order = ['cmd', 'ctrl', 'alt', 'shift', 'win', 'fn'];
  const uniqueMods = [...new Set(mods)].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const normalized = [...uniqueMods, normalizedKey].join('+');
  // On Windows the combo is translated here, so the classifier judges the keys that are pressed.
  return os === 'win32' ? windowsCombo(normalized) : normalized;
}

// ── Parse ───────────────────────────────────────────────────────────────────

export function parseAction(raw: string): Action {
  const line = raw.trim();
  const m = /^([a-z_]+)\b/.exec(line);
  if (!m) throw new ParseError('expected an action name', line);
  const verb = m[1];
  let i = skipSpaces(line, verb.length);
  const rest = line.slice(i);
  const tokens = rest.split(/\s+/).filter(Boolean);
  const str = (): string => {
    const [value, next] = readString(line, i, line);
    i = skipSpaces(line, next);
    return value;
  };
  const end = () => {
    if (i < line.length && line.slice(i).trim()) throw new ParseError(`unexpected "${line.slice(i).trim()}"`, line);
  };

  switch (verb) {
    case 'press':
      if (tokens.length !== 1) throw new ParseError('press takes one id', line);
      return { kind: 'press', id: readId(tokens[0], line) };
    case 'context':
      if (tokens.length !== 1) throw new ParseError('context takes one id', line);
      return { kind: 'context', id: readId(tokens[0], line) };
    case 'set': {
      const id = readId(tokens[0], line);
      i = skipSpaces(line, i + tokens[0].length);
      const text = str();
      end();
      return { kind: 'set', id, text };
    }
    case 'type': {
      const text = str();
      end();
      if (!text) throw new ParseError('type needs text', line);
      return { kind: 'type', text };
    }
    case 'key': {
      if (tokens.length < 1 || tokens.length > 2) throw new ParseError('key takes a combo and an optional xN', line);
      let repeat = 1;
      if (tokens[1]) {
        const r = /^x(\d{1,2})$/.exec(tokens[1]);
        if (!r) throw new ParseError('repeat is written x3', line);
        repeat = Math.min(20, Math.max(1, Number(r[1])));
      }
      return { kind: 'key', combo: normalizeCombo(tokens[0], line), repeat };
    }
    case 'menu': {
      const path = str()
        .split('>')
        .map((s) => s.trim())
        .filter(Boolean);
      end();
      if (path.length < 2) throw new ParseError('menu path needs at least "Menu > Item"', line);
      return { kind: 'menu', path };
    }
    case 'select': {
      const id = readId(tokens[0], line);
      const r = /^(\d+)\.\.(\d+)$/.exec(tokens[1] ?? '');
      if (!r || tokens.length !== 2) throw new ParseError('select is written select #id start..end', line);
      const start = Number(r[1]);
      const endIdx = Number(r[2]);
      if (endIdx < start) throw new ParseError('select range is backwards', line);
      return { kind: 'select', id, start, end: endIdx };
    }
    case 'click':
    case 'rightclick':
    case 'doubleclick': {
      if (line[i] === '"') {
        if (verb !== 'click') throw new ParseError(`${verb} needs coordinates`, line);
        const description = str();
        end();
        return { kind: 'click_target', description };
      }
      const r = /^(-?\d{1,5}),\s*(-?\d{1,5})$/.exec(rest.trim());
      if (!r) throw new ParseError('click takes "description" or x,y', line);
      return {
        kind: 'click_point',
        x: Number(r[1]),
        y: Number(r[2]),
        button: verb === 'rightclick' ? 'right' : 'left',
        count: verb === 'doubleclick' ? 2 : 1,
      };
    }
    case 'scroll': {
      let id: number | null = null;
      let k = 0;
      if (tokens[0]?.startsWith('#')) {
        id = readId(tokens[0], line);
        k = 1;
      }
      const direction = tokens[k];
      if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') {
        throw new ParseError('scroll direction is up, down, left or right', line);
      }
      const amount = tokens[k + 1] ? Number(tokens[k + 1]) : 3;
      if (!Number.isInteger(amount) || amount < 1 || amount > 50 || tokens.length > k + 2) throw new ParseError('scroll amount is 1–50', line);
      return { kind: 'scroll', id, direction, amount };
    }
    case 'drag': {
      if (tokens.length !== 3 || tokens[1] !== '->') throw new ParseError('drag is written drag #a -> #b', line);
      return { kind: 'drag', from: readId(tokens[0], line), to: readId(tokens[2], line) };
    }
    case 'find': {
      const query = str();
      end();
      if (!query.trim()) throw new ParseError('find needs a query', line);
      return { kind: 'find', query };
    }
    case 'open_app': {
      const app = str();
      end();
      if (!app.trim()) throw new ParseError('open_app needs an app', line);
      return { kind: 'open_app', app };
    }
    case 'open_url': {
      const url = str();
      end();
      return { kind: 'open_url', url };
    }
    case 'script': {
      const id = str();
      if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(id)) throw new ParseError('script id looks like area.name', line);
      const params: Record<string, string> = {};
      while (i < line.length) {
        const km = /^([a-z_][a-z0-9_]*)=/.exec(line.slice(i));
        if (!km) throw new ParseError('script params are written name="value"', line);
        i += km[0].length;
        params[km[1]] = str();
      }
      return { kind: 'script', id, params };
    }
    case 'shortcut': {
      const name = str();
      end();
      return { kind: 'shortcut', name };
    }
    case 'wait': {
      const ms = Number(tokens[0]);
      if (!Number.isInteger(ms) || ms < 0 || tokens.length !== 1) throw new ParseError('wait takes milliseconds', line);
      return { kind: 'wait', ms: Math.min(ms, 10_000) };
    }
    case 'look':
      if (tokens.length) throw new ParseError('look takes no arguments', line);
      return { kind: 'look' };
    case 'ask': {
      const question = str();
      end();
      return { kind: 'ask', question };
    }
    case 'done': {
      const summary = str();
      end();
      return { kind: 'done', summary };
    }
    case 'fail': {
      const reason = str();
      end();
      return { kind: 'fail', reason };
    }
    default:
      throw new ParseError(`unknown action "${verb}"`, line);
  }
}

/**
 * Parses a whole pilot turn. Lenient about blank lines, code fences, leading
 * "- " bullets and lines of prose (thinking mode and endpoints run without the
 * grammar); strict about each line that starts with an action verb. Stops after
 * the first terminal action.
 */
// ── Other reply formats ─────────────────────────────────────────────────────

type Args = Record<string, unknown>;

const pick = (a: Args, ...keys: string[]): unknown => {
  for (const k of keys) if (a[k] !== undefined && a[k] !== null && a[k] !== '') return a[k];
  return undefined;
};
const idOf = (v: unknown): string | null => {
  const m = /^#?(\d{1,6})$/.exec(String(v ?? '').trim());
  return m ? `#${m[1]}` : null;
};

/**
 * One action line from a structured call (a JSON object or a tool call): the
 * verb and its arguments by name, or `_` for a lone unnamed argument. Null when
 * it isn't a Wayward action or the arguments don't fit.
 */
export function actionFromCall(verbRaw: string, args: Args): string | null {
  const verb = verbRaw.trim().toLowerCase();
  if (!ACTION_VERBS.has(verb)) return null;
  const only = args._;
  const id = idOf(pick(args, 'id', 'element', 'element_id', 'elementId', 'target', 'node') ?? only);
  const text = (...keys: string[]) => {
    const v = pick(args, ...keys, '_');
    return typeof v === 'string' || typeof v === 'number' ? String(v) : null;
  };
  const str = (...keys: string[]) => {
    const v = text(...keys);
    return v === null ? null : quote(v);
  };
  switch (verb) {
    case 'press':
    case 'context':
      return id ? `${verb} ${id}` : null;
    case 'set': {
      const v = text('text', 'value', 'content');
      return id && v !== null && v !== String(only) ? `set ${id} ${quote(v)}` : null;
    }
    case 'type':
      return (s => (s ? `type ${s}` : null))(str('text', 'value', 'content'));
    case 'key': {
      const combo = text('combo', 'key', 'keys');
      const repeat = Number(pick(args, 'repeat', 'times', 'count') ?? 1);
      return combo ? `key ${combo.trim()}${repeat > 1 ? ` x${Math.min(20, Math.round(repeat))}` : ''}` : null;
    }
    case 'menu': {
      const path = pick(args, 'path', 'menu', 'items', '_');
      const joined = Array.isArray(path) ? path.map(String).join(' > ') : typeof path === 'string' ? path : null;
      return joined ? `menu ${quote(joined)}` : null;
    }
    case 'click':
    case 'rightclick':
    case 'doubleclick': {
      const x = pick(args, 'x');
      const y = pick(args, 'y');
      if (x !== undefined && y !== undefined) return `${verb} ${Math.round(Number(x))},${Math.round(Number(y))}`;
      if (id && verb === 'click') return `press ${id}`;
      const d = str('description', 'target', 'text');
      return d && verb === 'click' ? `click ${d}` : null;
    }
    case 'scroll': {
      const dir = text('direction', 'dir');
      const amount = pick(args, 'amount', 'times', 'count');
      return dir ? `scroll ${id ? `${id} ` : ''}${dir.trim()}${amount !== undefined ? ` ${Math.round(Number(amount))}` : ''}` : null;
    }
    case 'drag': {
      const from = idOf(pick(args, 'from', 'source'));
      const to = idOf(pick(args, 'to', 'target', 'destination'));
      return from && to ? `drag ${from} -> ${to}` : null;
    }
    case 'find':
      return (s => (s ? `find ${s}` : null))(str('query', 'text'));
    case 'open_app':
      return (s => (s ? `open_app ${s}` : null))(str('app', 'name', 'application', 'bundle_id', 'target'));
    case 'open_url':
      return (s => (s ? `open_url ${s}` : null))(str('url', 'href', 'link'));
    case 'shortcut':
      return (s => (s ? `shortcut ${s}` : null))(str('name', 'shortcut'));
    case 'wait': {
      const ms = Number(pick(args, 'ms', 'milliseconds', '_') ?? 500);
      return Number.isFinite(ms) ? `wait ${Math.max(0, Math.round(ms))}` : null;
    }
    case 'look':
      return 'look';
    case 'ask':
      return (s => (s ? `ask ${s}` : null))(str('question', 'text', 'message'));
    case 'done':
      return `done ${str('summary', 'text', 'message', 'answer', 'result') ?? '""'}`;
    case 'fail':
      return `fail ${str('reason', 'text', 'message') ?? '""'}`;
    default:
      return null; // select, script: too easy to get wrong from guessed argument names
  }
}

/** A tool-call argument as text: models write line breaks there as \\n. */
function unescapeArg(v: string): string {
  return v.replace(/\\(["\\nt])/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
}

/** A tool name as a Wayward verb: as it is, or without a made-up prefix ("mac_press", "computer_open_app"). */
function toolVerb(name: string): string | null {
  const v = name.trim().toLowerCase();
  if (ACTION_VERBS.has(v)) return v;
  const cut = v.slice(v.indexOf('_') + 1);
  return v.includes('_') && ACTION_VERBS.has(cut) ? cut : null;
}

/** The verb and arguments of a JSON object a model wrote as its action, if it is one. */
function callFromJson(obj: unknown): string | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const o = obj as Args;
  const fn = (o.function && typeof o.function === 'object' ? o.function : null) as Args | null;
  const verb = pick(o, 'action', 'name', 'tool', 'type', 'verb') ?? (fn ? pick(fn, 'name') : undefined);
  if (typeof verb !== 'string' || !toolVerb(verb)) return null;
  let args: unknown = pick(o, 'arguments', 'args', 'parameters', 'params', 'input') ?? (fn ? pick(fn, 'arguments') : undefined);
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = { _: args };
    }
  }
  const merged: Args = { ...o, ...(args && typeof args === 'object' ? (args as Args) : {}) };
  // "type" names the verb here, not the text to type.
  if (merged.type === verb) delete merged.type;
  return actionFromCall(toolVerb(verb)!, merged);
}

/**
 * Rewrites actions written as JSON objects or as tool calls
 * (`<tool_call><function=open_app>Mail</function></tool_call>`,
 * `<function=press><parameter=id>12</parameter></function>`) into action
 * lines. Models behind an endpoint run without the grammar, and several reach
 * for their native tool-call format; anything that isn't a Wayward action is
 * left as it was.
 */
export function rewriteStructured(text: string): string {
  let out = text;
  if (/<function[=\s>]|<tool_call>/i.test(out)) {
    // Arguments inside the tag: <function=open_app name="Mail">, <function=press #50 />.
    out = out.replace(/<function=([a-z_]+)\s+([^>]*?)\/?>(?:\s*<\/function>)?/gi, (whole, rawVerb: string, inner: string) => {
      const verb = toolVerb(rawVerb);
      if (!verb) return whole;
      const args: Args = {};
      for (const m of inner.matchAll(/([a-z_]+)\s*=\s*"((?:[^"\\]|\\.)*)"/gi)) args[m[1]] = unescapeArg(m[2]);
      const bare = inner.replace(/([a-z_]+)\s*=\s*"((?:[^"\\]|\\.)*)"/gi, '').trim();
      const asLine = bare ? tryParseAction(`${verb} ${bare}`) : null;
      if (asLine) return `\n${formatAction(asLine)}\n`;
      if (bare && !Object.keys(args).length) args._ = bare;
      const line = actionFromCall(verb, args);
      return line ? `\n${line}\n` : whole;
    });
    out = out.replace(/<function=([a-z_]+)>([\s\S]*?)<\/function>/gi, (whole, rawVerb: string, body: string) => {
      const params = [...body.matchAll(/<parameter=([a-z_]+)>([\s\S]*?)<\/parameter>/gi)];
      const args: Args = {};
      for (const m of params) args[m[1]] = unescapeArg(m[2].trim());
      // A generic tool ("act", "computer") whose "action" parameter names the verb.
      const verb = toolVerb(rawVerb) ?? (typeof args.action === 'string' ? toolVerb(args.action) : null);
      if (!verb) return whole;
      // A parameter naming the tool itself ("action": "open_app") is not an argument.
      for (const [k, v] of Object.entries(args)) if ((k === 'action' || k === 'tool') && toolVerb(String(v)) === verb) delete args[k];
      if (!params.length) {
        // Broken tags ("<parameter=Mail</parameter>", a stray "</parameter>"): keep only the text.
        const bare = body.replace(/<parameter=([^<>]*)<\/parameter>/gi, '$1').replace(/<\/?parameter[^>]*>/gi, '').trim();
        // The whole action line as the body: <function=set>#60 "dana@example.com"</function>.
        const asLine = bare ? tryParseAction(`${verb} ${bare}`) : verb === 'look' ? tryParseAction('look') : null;
        if (asLine) return `\n${formatAction(asLine)}\n`;
        if (bare) args._ = bare;
      }
      const line = actionFromCall(verb, args);
      return line ? `\n${line}\n` : whole;
    });
    // The action written as a tag: <open_app "Mail"></open_app>, <set #60 "x"></set>.
    out = out.replace(/<([a-z_]+) ([^<>]+)>(?:\s*<\/\1>)?/gi, (whole, rawVerb: string, rest: string) => {
      const verb = toolVerb(rawVerb);
      const action = verb ? tryParseAction(`${verb} ${rest.trim()}`) : null;
      return action ? `\n${formatAction(action)}\n` : whole;
    });
    // Leftover tags: <tool_call>, a </function> with no opening, …
    out = out.replace(/<\/?(tool_calls?|function)>/gi, '\n');
  }
  if (/\{[\s\S]*"\s*:/.test(out)) {
    out = out.replace(/\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g, (whole) => {
      let obj: unknown;
      try {
        obj = JSON.parse(whole);
      } catch {
        return whole;
      }
      const line = callFromJson(obj);
      return line ? `\n${line}\n` : whole;
    });
    // A JSON array of such objects: its brackets and commas are left on lines of their own.
    out = out.replace(/^\s*[\[\],]+\s*$/gm, '');
  }
  return out;
}

/**
 * An action line with a note run onto its end ("press #50> waiting for the
 * form"): the action before the ">", when the whole line doesn't parse.
 */
function actionBeforeNote(line: string): Action | null {
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && inString) {
      i++;
      continue;
    }
    if (c === '"') inString = !inString;
    else if (c === '>' && !inString && line[i - 1] !== '-') return tryParseAction(line.slice(0, i));
  }
  return null;
}

/** Verbs whose last argument is a quoted string. */
const STRING_LAST = new Set(['set', 'type', 'find', 'open_app', 'open_url', 'shortcut', 'menu', 'click', 'ask', 'done', 'fail']);
/** Verbs whose string is prose for the user: written without quotes, it is still the text. */
const PROSE_VERBS = new Set(['ask', 'done', 'fail']);

/**
 * A string action that doesn't parse as written, read leniently: the text runs
 * from the first quote to the last (`done "The title is "Waywards"."`, `set #83
 * "…"Done.`, `type "…"</type>`), and ask/done/fail without a leading quote
 * take the rest of the line (`done Created the note "Groceries"`).
 */
function lenientAction(line: string, prose: string | null = null): Action | null {
  const m = /^([a-z_]+)\s*/.exec(line);
  if (!m || !STRING_LAST.has(m[1])) return null;
  const verb = m[1];
  const rest = line.slice(m[0].length).trim();
  // A bare "done" with its summary written on the line above.
  if (verb === 'done' && !rest) return { kind: 'done', summary: prose ?? '' };
  const first = rest.indexOf('"');
  if (PROSE_VERBS.has(verb) && first !== 0) return rest ? tryParseAction(`${verb} ${quote(rest)}`) : null;
  const last = rest.lastIndexOf('"');
  if (first < 0 || last <= first) return null;
  const value = rest.slice(first + 1, last).replace(/\\(["\\nt])/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
  return tryParseAction(`${verb} ${rest.slice(0, first)}${quote(value)}`);
}

const openQuotes = (line: string): boolean => (line.replace(/\\./g, '').match(/"/g)?.length ?? 0) % 2 === 1;

/** Joins an action whose quoted text runs over several lines ("set #63 "Hi Dana,⏎⏎Thanks…"") into one line. */
function joinOpenStrings(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const bare = line.trim().replace(/^[-*]\s+/, '');
    if (startsWithVerb(bare) && openQuotes(line)) {
      let j = i + 1;
      let joined = line;
      while (j < lines.length && j - i <= 40) {
        joined += `\\n${lines[j]}`;
        if (openQuotes(lines[j])) break;
        j++;
      }
      if (j < lines.length && j - i <= 40) {
        line = joined;
        i = j;
      }
    }
    out.push(line);
  }
  return out;
}

/** An action written at the end of the note line ("> Checking Mail… open_app "Mail""), or null. */
function actionInNote(note: string): { note: string; action: Action } | null {
  // Right after punctuation with no space ("…shortcut.key cmd+n"), any verb; after a space,
  // only a verb with an id or a quoted string, so prose ("take a look") stays prose.
  for (const m of note.matchAll(/(?:[.:;!?…)]([a-z_]+) |(?:^|\s)([a-z_]+) (?=["#]))|[.:;!?…)](look)$/g)) {
    const verb = m[1] ?? m[2] ?? m[3];
    if (!ACTION_VERBS.has(verb)) continue;
    const at = m.index! + m[0].lastIndexOf(verb);
    const action = tryParseAction(note.slice(at));
    if (action) return { note: note.slice(0, at).trim(), action };
  }
  return null;
}

export function parseTurn(raw: string): Turn {
  const text = rewriteStructured(raw);
  let note: string | null = null;
  let seenNote = false;
  const actions: Action[] = [];
  const dropped: string[] = [];
  let lastProse: string | null = null;
  for (const rawLine of joinOpenStrings(text.split('\n'))) {
    let line = rawLine.trim();
    if (!line || line.startsWith('```')) continue;
    if (line.startsWith('>')) {
      const body = line.slice(1).trim();
      if (!seenNote && actions.length === 0) {
        seenNote = true;
        note = body || null;
        continue;
      }
      // Without a grammar (endpoints) a model sometimes writes an action on a second "> " line.
      // Keep it only if it parses; otherwise it is more note text.
      const action = tryParseAction(body);
      if (!action) continue;
      line = body;
    }
    if (line.startsWith('#') && !/^#\d/.test(line)) continue; // comment
    line = line.replace(/^[-*]\s+/, '').replace(/^\d+[.)]\s+/, '');
    // Prose around the actions ("Sure, I'll open Safari:"). A line that starts with an action
    // verb, in any case, still has to parse, so a garbled action is a format error, not skipped.
    if (!startsWithVerb(line)) {
      lastProse = line;
      continue;
    }
    if (actions.length >= MAX_ACTIONS_PER_TURN) {
      // Past the limit: not run, but the pilot hears which, so it doesn't think they happened.
      if (!PROSE_VERBS.has(/^[a-z_]+/i.exec(line)![0].toLowerCase())) dropped.push(line);
      continue;
    }
    let action: Action;
    try {
      action = parseAction(line);
    } catch (error) {
      const salvaged = actionBeforeNote(line) ?? lenientAction(line, lastProse);
      if (!salvaged) throw error;
      action = salvaged;
    }
    actions.push(action);
    if (TERMINAL_KINDS.has(actions[actions.length - 1].kind)) break;
  }
  // Small models sometimes write their first action as the note ("> press #50").
  // It is what they meant to do first, so run it rather than drop it.
  if (note !== null) {
    let noteAction: Action | null = null;
    try {
      noteAction = parseAction(note);
    } catch {
      noteAction = null;
    }
    if (noteAction) {
      note = null;
      if (TERMINAL_KINDS.has(noteAction.kind)) return { note, actions: [noteAction] };
      actions.unshift(noteAction);
    }
  }
  // An action stuck to the end of the note ("> Checking.find "Groceries""): it was meant to run first.
  if (note) {
    const found = actionInNote(note);
    if (found) {
      note = found.note || null;
      if (TERMINAL_KINDS.has(found.action.kind)) {
        if (!actions.length) actions.push(found.action);
      } else {
        actions.unshift(found.action);
      }
    }
  }
  if (actions.length > MAX_ACTIONS_PER_TURN) dropped.unshift(...actions.splice(MAX_ACTIONS_PER_TURN).map(formatAction));
  if (!actions.length) throw new ParseError('no actions in reply', text.slice(0, 200));
  // done/ask/fail must come on their own turn, after the pilot has seen the result.
  if (actions.length > 1 && TERMINAL_KINDS.has(actions[actions.length - 1].kind)) actions.pop();
  return dropped.length ? { note, actions, dropped } : { note, actions };
}

function tryParseAction(line: string): Action | null {
  try {
    return parseAction(line);
  } catch {
    return null;
  }
}

function startsWithVerb(line: string): boolean {
  const m = /^([a-z_]+)/i.exec(line);
  return !!m && ACTION_VERBS.has(m[1].toLowerCase());
}

// ── Format ──────────────────────────────────────────────────────────────────

export function formatAction(a: Action): string {
  switch (a.kind) {
    case 'press':
      return `press #${a.id}`;
    case 'set':
      return `set #${a.id} ${quote(a.text)}`;
    case 'type':
      return `type ${quote(a.text)}`;
    case 'key':
      return a.repeat > 1 ? `key ${a.combo} x${a.repeat}` : `key ${a.combo}`;
    case 'menu':
      return `menu ${quote(a.path.join(' > '))}`;
    case 'select':
      return `select #${a.id} ${a.start}..${a.end}`;
    case 'context':
      return `context #${a.id}`;
    case 'click_target':
      return `click ${quote(a.description)}`;
    case 'click_point':
      return `${a.count === 2 ? 'doubleclick' : a.button === 'right' ? 'rightclick' : 'click'} ${a.x},${a.y}`;
    case 'scroll':
      return `scroll ${a.id != null ? `#${a.id} ` : ''}${a.direction} ${a.amount}`;
    case 'drag':
      return `drag #${a.from} -> #${a.to}`;
    case 'find':
      return `find ${quote(a.query)}`;
    case 'open_app':
      return `open_app ${quote(a.app)}`;
    case 'open_url':
      return `open_url ${quote(a.url)}`;
    case 'script':
      return `script ${quote(a.id)}${Object.entries(a.params).map(([k, v]) => ` ${k}=${quote(v)}`).join('')}`;
    case 'shortcut':
      return `shortcut ${quote(a.name)}`;
    case 'wait':
      return `wait ${a.ms}`;
    case 'look':
      return 'look';
    case 'ask':
      return `ask ${quote(a.question)}`;
    case 'done':
      return `done ${quote(a.summary)}`;
    case 'fail':
      return `fail ${quote(a.reason)}`;
  }
}

export function formatTurn(turn: Turn): string {
  return [turn.note ? `> ${turn.note}` : null, ...turn.actions.map(formatAction)].filter(Boolean).join('\n');
}

// ── Grammar ─────────────────────────────────────────────────────────────────

/**
 * GBNF for llama.cpp. `vision` adds coordinate clicks and `look`, which only
 * make sense when the pilot can see images.
 */
export function actionGrammar(opts: { vision: boolean; maxActions?: number; os?: OS }): string {
  const max = opts.maxActions ?? MAX_ACTIONS_PER_TURN;
  const visionActions = opts.vision ? ' | clickpt | look' : '';
  const windows = (opts.os ?? currentOS()) === 'win32';
  // Windows: a Windows key instead of fn, and no Apple Shortcuts.
  const shortcutStep = windows ? '' : ' | shortcut';
  const modRule = windows ? 'mod ::= "cmd" | "shift" | "alt" | "ctrl" | "win"' : 'mod ::= "cmd" | "shift" | "alt" | "ctrl" | "fn"';
  const shortcutRule = windows ? '' : 'shortcut ::= "shortcut " str\n';
  return String.raw`root ::= note body
note ::= "> " notechar{1,100} "\n"
notechar ::= [^\n<>{}]
body ::= terminal | step ("\n" step){0,${max - 1}}
step ::= press | set | type | key | menu | select | context | clicktarget | scroll | drag | find | openapp | openurl | script${shortcutStep} | wait${visionActions}
terminal ::= ask | done | fail
id ::= "#" [0-9]{1,6}
num ::= [0-9]{1,5}
str ::= "\"" strchar{0,400} "\""
strchar ::= [^"\\\n] | "\\" ["\\nt]
press ::= "press " id
set ::= "set " id " " str
type ::= "type " str
key ::= "key " combo (" x" [1-9])?
combo ::= (mod "+"){0,3} keyname
${modRule}
keyname ::= "return" | "tab" | "space" | "escape" | "delete" | "forwarddelete" | "up" | "down" | "left" | "right" | "home" | "end" | "pageup" | "pagedown" | "f" [1-9] | "f1" [0-9] | [a-z0-9] | [-=,./;'\[\]\\` + "`" + String.raw`]
menu ::= "menu " str
select ::= "select " id " " num ".." num
context ::= "context " id
clicktarget ::= "click " str
clickpt ::= ("click " | "rightclick " | "doubleclick ") num "," num
look ::= "look"
scroll ::= "scroll " (id " ")? ("up" | "down" | "left" | "right") " " [1-9] [0-9]?
drag ::= "drag " id " -> " id
find ::= "find " str
openapp ::= "open_app " str
openurl ::= "open_url " str
script ::= "script " str (" " [a-z_]{1,24} "=" str){0,6}
${shortcutRule}wait ::= "wait " [0-9]{1,4}
ask ::= "ask " str
done ::= "done " str
fail ::= "fail " str
`;
}
