// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// These tests check the macOS behaviour; they run the same on any OS (see windows.test.ts for Windows).
process.env.WAYWARD_PLATFORM ??= 'darwin';

import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAction, parseTurn, formatAction, normalizeCombo, ParseError, type Action } from '../src/dsl/actions.ts';

const roundTrip: string[] = [
  'press #42',
  'set #17 "Q4 report"',
  'type "hello \\"world\\""',
  'key cmd+shift+4',
  'key tab x3',
  'menu "File > Export…"',
  'select #17 0..5',
  'context #42',
  'click "blue Export button"',
  'click 812,430',
  'rightclick 10,-20',
  'doubleclick 5,5',
  'scroll #9 down 3',
  'scroll up 2',
  'drag #3 -> #11',
  'find "Subject field"',
  'open_app "com.tinyspeck.slackmacgap"',
  'open_url "https://example.com/a?b=c"',
  'script "finder.rename_sequence" folder="~/Desktop" pattern="trip-{nn}"',
  'shortcut "Make GIF"',
  'wait 500',
  'look',
  'ask "Which Dana — Dana Ruiz or Dana Lee?"',
  'done "Sent the draft to Dana"',
  'fail "The file does not exist"',
];

test('every action round-trips through parse and format', () => {
  for (const line of roundTrip) assert.equal(formatAction(parseAction(line)), line, line);
});

test('combos normalize modifier order and aliases', () => {
  assert.equal(normalizeCombo('Shift+Cmd+4'), 'cmd+shift+4');
  assert.equal(normalizeCombo('option+enter'), 'alt+return');
  assert.equal(normalizeCombo('control+esc'), 'ctrl+escape');
  assert.throws(() => normalizeCombo('hyper+a'), ParseError);
  assert.throws(() => normalizeCombo('cmd+banana'), ParseError);
});

test('turns take a note, cap at four actions, and stop at a terminal', () => {
  const t = parseTurn('> Rename them\npress #1\npress #2\ndone "ok"\npress #3');
  assert.equal(t.note, 'Rename them');
  // a terminal after steps is dropped: it must be verified on its own turn
  assert.deepEqual(t.actions.map((a: Action) => a.kind), ['press', 'press']);
  assert.deepEqual(parseTurn('done "ok"').actions.map((a: Action) => a.kind), ['done']);
  const many = parseTurn('press #1\npress #2\npress #3\npress #4\npress #5');
  assert.equal(many.actions.length, 4);
});

test('lenient about fences and bullets, strict about actions', () => {
  const t = parseTurn('```\n- press #3\n2. key return\n```');
  assert.equal(t.actions.length, 2);
  assert.throws(() => parseTurn('press 3'), ParseError);
  assert.throws(() => parseTurn('teleport #3'), ParseError);
  assert.throws(() => parseTurn('> just a note'), ParseError);
  assert.throws(() => parseAction('type "unterminated'), ParseError);
  assert.throws(() => parseAction('select #1 5..2'), ParseError);
});

test('script params parse with escapes', () => {
  const a = parseAction('script "shortcuts.run" name="Say \\"hi\\"" input="a b"');
  assert.deepEqual(a, { kind: 'script', id: 'shortcuts.run', params: { name: 'Say "hi"', input: 'a b' } });
});

import { matchFastPath } from '../src/agent/fastpath.ts';
test('fast paths', () => {
  assert.equal(matchFastPath('open Safari')?.name, 'open_app');
  assert.equal(matchFastPath('Open com.apple.Safari')?.name, 'open_app');
  assert.equal(matchFastPath('go to github.com')?.actions[0].kind, 'open_url');
  assert.equal(matchFastPath('open safari and search for dogs'), null);
  assert.equal(matchFastPath('set volume to 30')?.name, 'volume');
  assert.equal(matchFastPath('turn on dark mode')?.actions[0].kind, 'script');
  assert.equal(matchFastPath('search for wayward dogs')?.name, 'web_search');
  assert.equal(matchFastPath('email dana the report'), null);
});

test('an action written as the note runs first', async () => {
  const { parseTurn } = await import('../src/dsl/actions.ts');
  const t = parseTurn('> press #50\nset #60 "x"');
  assert.equal(t.note, null);
  assert.deepEqual(t.actions.map((a) => a.kind), ['press', 'set']);
  const f = parseTurn('> fail "no fields"\ndone "x"');
  assert.deepEqual(f.actions.map((a) => a.kind), ['fail']);
  assert.equal(parseTurn('> Opening a new email\npress #50').note, 'Opening a new email');
});

test('parseTurn skips prose around actions (endpoints run without the grammar)', () => {
  const t = parseTurn("> Opening Safari\nSure, I'll open Safari first.\nopen_app \"Safari\"\nThat should bring it to the front.");
  assert.equal(t.note, 'Opening Safari');
  assert.deepEqual(t.actions, [{ kind: 'open_app', app: 'Safari' }]);
  // An action on a second "> " line is kept; a second note line is not.
  const second = parseTurn('> Composing\n> press #4\n> then the body\nset #5 "hi"');
  assert.equal(second.note, 'Composing');
  assert.deepEqual(second.actions.map((a: Action) => a.kind), ['press', 'set']);
  // A line that starts with an action verb must still parse, in any case.
  assert.throws(() => parseTurn('> Opening\nI will press the button.\npress the OK button'), ParseError);
  assert.throws(() => parseTurn('Press #4\ntype "x"'), ParseError);
  assert.throws(() => parseTurn('Here is my plan.\nNothing to do yet.'), ParseError);
});

describe('replies from models that write their own action format', () => {
  it('reads Qwen/MiMo-style tool calls', () => {
    const t = parseTurn('Opening Mail to compose the message.<tool_call><function=open_app>Mail</function></tool_call>');
    assert.deepEqual(t.actions, [{ kind: 'open_app', app: 'Mail' }]);
    const p = parseTurn('> fill it\n<tool_call>\n<function=set>\n<parameter=id>12</parameter>\n<parameter=text>hi there</parameter>\n</function>\n</tool_call>');
    assert.deepEqual(p.actions, [{ kind: 'set', id: 12, text: 'hi there' }]);
  });

  it('reads JSON actions, alone, fenced, in a list or as a function call', () => {
    assert.deepEqual(parseTurn('```json\n{"action": "press", "id": 80}\n```').actions, [{ kind: 'press', id: 80 }]);
    assert.deepEqual(parseTurn('> type it\n[{"action":"type","text":"Groceries"},{"action":"key","combo":"return"}]').actions, [
      { kind: 'type', text: 'Groceries' },
      { kind: 'key', combo: 'return', repeat: 1 },
    ]);
    assert.deepEqual(parseTurn('{"name":"press","arguments":"{\\"id\\": \\"#7\\"}"}').actions, [{ kind: 'press', id: 7 }]);
    assert.deepEqual(parseTurn('{"action":"done","summary":"The title is Waywards"}').actions, [{ kind: 'done', summary: 'The title is Waywards' }]);
  });

  it('leaves other JSON and unknown tools alone', () => {
    assert.throws(() => parseTurn('{"thought": "hmm"}'), ParseError);
    assert.throws(() => parseTurn('<tool_call><function=delete_everything>now</function></tool_call>'), ParseError);
  });

  it('takes the action when a note runs onto its line', () => {
    assert.deepEqual(parseTurn('press #50> I\'m waiting for the compose fields to appear.').actions, [{ kind: 'press', id: 50 }]);
    // ">" inside quotes and "->" are not notes.
    assert.deepEqual(parseTurn('> menu\nmenu "File > Save"').actions, [{ kind: 'menu', path: ['File', 'Save'] }]);
    assert.deepEqual(parseTurn('> drag\ndrag #3 -> #4').actions, [{ kind: 'drag', from: 3, to: 4 }]);
    assert.throws(() => parseTurn('press #x> note'), ParseError);
  });
});

describe('lenient reading of what models actually wrote (live run, 2026-12-19)', () => {
  const one = (reply: string) => parseTurn(reply).actions;

  it('done with quotes inside, or without quotes', () => {
    assert.deepEqual(one('> found it\ndone "The article\'s title is "Waywards at work"."'), [{ kind: 'done', summary: 'The article\'s title is "Waywards at work".' }]);
    assert.deepEqual(one('done Created note "Groceries" with eggs, milk and bread.'), [{ kind: 'done', summary: 'Created note "Groceries" with eggs, milk and bread.' }]);
  });

  it('text left after the closing quote', () => {
    assert.deepEqual(one('> fill\nset #83 "Thanks!"Done.'), [{ kind: 'set', id: 83, text: 'Thanks!' }]);
    assert.deepEqual(one('> fill\ntype "Groceries"</type>'), [{ kind: 'type', text: 'Groceries' }]);
  });

  it('real line breaks inside a quoted string', () => {
    assert.deepEqual(one('> write\nset #63 "Hi Dana,\n\nSee you Tuesday.\nHenri"\npress #50'), [
      { kind: 'set', id: 63, text: 'Hi Dana,\n\nSee you Tuesday.\nHenri' },
      { kind: 'press', id: 50 },
    ]);
  });

  it('the action at the end of the note line', () => {
    const t = parseTurn('> I\'m checking Mail first. open_app "Mail"');
    assert.deepEqual(t.actions, [{ kind: 'open_app', app: 'Mail' }]);
    assert.equal(t.note, 'I\'m checking Mail first.');
    assert.throws(() => parseTurn('> I will press the big button'), ParseError);
  });

  it('broken and prefixed tool calls', () => {
    assert.deepEqual(one('<function=mac_press><parameter=id>50</parameter></function>'), [{ kind: 'press', id: 50 }]);
    assert.deepEqual(one('<function=set>#60 "dana@example.com"</function>'), [{ kind: 'set', id: 60, text: 'dana@example.com' }]);
    assert.deepEqual(one('<function=press>#50</parameter></function>'), [{ kind: 'press', id: 50 }]);
    assert.deepEqual(one('<function=open_app><parameter=Mail</parameter></function>'), [{ kind: 'open_app', app: 'Mail' }]);
  });

  it('still rejects a garbled action', () => {
    assert.throws(() => parseTurn('> x\npress #abc'), ParseError);
    assert.throws(() => parseTurn('> x\nset #5'), ParseError);
  });
});

describe('third live run (2026-12-19)', () => {
  it('says which actions past the limit did not run', () => {
    const t = parseTurn('> compose\nopen_app "Mail"\nwait 500\nkey cmd+n\nwait 500\nset #60 "dana@example.com"\nset #61 "Running late"\ndone "sent"');
    assert.equal(t.actions.length, 4);
    assert.deepEqual(t.dropped, ['set #60 "dana@example.com"', 'set #61 "Running late"']);
    assert.equal(parseTurn('> x\npress #1').dropped, undefined);
  });

  it('runs an action stuck to the note even when others follow', () => {
    const t = parseTurn('> Creating a Groceries note with three items.press #80\nwait 500');
    assert.deepEqual(t.actions, [{ kind: 'press', id: 80 }, { kind: 'wait', ms: 500 }]);
    assert.equal(t.note, 'Creating a Groceries note with three items.');
    assert.deepEqual(parseTurn('> Typing the note.type "Groceries\\neggs"').actions, [{ kind: 'type', text: 'Groceries\neggs' }]);
    assert.deepEqual(parseTurn('> I need you to open one manually.ask "Press Command-N, then tell me."').actions, [{ kind: 'ask', question: 'Press Command-N, then tell me.' }]);
  });

  it('reads more MiMo tool-call shapes', () => {
    const one = (r: string) => parseTurn(r).actions;
    assert.deepEqual(one('<tool_call><function=open_app><parameter=target>Mail</parameter><parameter=action>open_app</parameter></function></tool_call>'), [{ kind: 'open_app', app: 'Mail' }]);
    assert.deepEqual(one('<function=open_app name="Mail"></function>'), [{ kind: 'open_app', app: 'Mail' }]);
    assert.deepEqual(one('<function=open_app name="Mail" /></function>'), [{ kind: 'open_app', app: 'Mail' }]);
    assert.deepEqual(one('<function=press #50 /></function>'), [{ kind: 'press', id: 50 }]);
    assert.deepEqual(one('Creating a new note first.<tool_call>> press #80</function>'), [{ kind: 'press', id: 80 }]);
    assert.deepEqual(one('<function=type><parameter=text>Groceries\\neggs\\nmilk</parameter></function>'), [{ kind: 'type', text: 'Groceries\neggs\nmilk' }]);
  });
});

describe('fourth live run (2026-12-19)', () => {
  it('a keyboard action stuck to the note, but not prose', () => {
    assert.deepEqual(parseTurn('> Trying the keyboard shortcut.key cmd+n').actions, [{ kind: 'key', combo: 'cmd+n', repeat: 1 }]);
    assert.throws(() => parseTurn('> Let me take a look'), ParseError);
    assert.throws(() => parseTurn('> I will wait for it'), ParseError);
  });

  it('a bare done takes its summary from the line above', () => {
    assert.deepEqual(parseTurn('Created the note "Groceries" with eggs, milk, and bread.\ndone').actions, [{ kind: 'done', summary: 'Created the note "Groceries" with eggs, milk, and bread.' }]);
  });

  it('a generic tool naming the verb, and the action written as a tag', () => {
    assert.deepEqual(parseTurn('<function=act><parameter=action>press</parameter><parameter=id>80</parameter></function>').actions, [{ kind: 'press', id: 80 }]);
    assert.deepEqual(parseTurn('<tool_call><open_app "Mail"></open_app>').actions, [{ kind: 'open_app', app: 'Mail' }]);
    assert.deepEqual(parseTurn('<tool_call><set #60 "dana@example.com"></set>').actions, [{ kind: 'set', id: 60, text: 'dana@example.com' }]);
  });
});
