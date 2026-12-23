// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// These tests check the macOS behaviour; they run the same on any OS (see windows.test.ts for Windows).
process.env.WAYWARD_PLATFORM ??= 'darwin';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockDriver, MOCK_SCRIPTS } from '@wayward/driver-client';
import { DEFAULT_SETTINGS, type ConfirmRequest, type CoreEvent, type Settings } from '@wayward/protocol';
import { TaskSession, type Pilot, type PilotCall } from '../src/agent/session.ts';
import { loadProfile } from '../src/models/profiles.ts';

function scriptedPilot(replies: string[]): Pilot & { calls: PilotCall[] } {
  const calls: PilotCall[] = [];
  return {
    vision: false,
    calls,
    async complete(call) {
      calls.push({ ...call, messages: structuredClone(call.messages) });
      const text = replies.shift() ?? 'fail "script exhausted"';
      call.onText?.(text, text);
      return { text, reasoning: '', finishReason: 'stop', timings: { promptTokens: 100, promptEvaluated: 20, promptMs: 1, predictedTokens: 10, predictedMs: 1, totalMs: 2, firstTokenMs: 1 } };
    },
  };
}

function mailScene(): MockDriver {
  const d = new MockDriver();
  d.addApp({
    info: { pid: 50, bundleId: 'com.apple.mail', name: 'Mail', active: true, hidden: false },
    window: { title: 'New Message', defaultButton: 4 },
    nodes: [
      { id: 1, role: 'AXTextField', label: 'To:', value: '' },
      { id: 2, role: 'AXTextField', label: 'Subject:', value: '' },
      { id: 3, role: 'AXTextArea', label: 'Message body', value: '' },
      { id: 4, role: 'AXButton', label: 'Send' },
    ],
    onPress: (node, scene) => {
      if (node.label === 'Send') scene.front!.window.title = 'Inbox';
    },
  });
  return d;
}

function harness(driver: MockDriver, pilot: Pilot | null, opts: { approve?: boolean; settings?: Partial<Settings> } = {}) {
  const events: CoreEvent[] = [];
  const confirms: ConfirmRequest[] = [];
  const settings = { ...DEFAULT_SETTINGS, ...opts.settings };
  const deps = {
    driver, pilot, profile: loadProfile('compact'), settings: () => settings, scripts: MOCK_SCRIPTS,
    emit: (e: CoreEvent) => events.push(e),
    confirm: async (req: ConfirmRequest) => { confirms.push(req); return opts.approve ?? true; },
    audit: () => undefined, memory: () => null, protectedPaths: ['Application Support/Wayward'], log: () => undefined,
  };
  return { deps, events, confirms };
}

test('drafts and sends an email, confirming the send with the recipient shown', async () => {
  const driver = mailScene();
  const pilot = scriptedPilot([
    '> Fill in the email\nset #1 "dana@example.com"\nset #2 "Q4 report"\nset #3 "Attached."',
    '> Send it\npress #4',
    'done "Sent the Q4 report email to Dana"',
  ]);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'email dana the q4 report').run();
  assert.equal(outcome.ok, true, outcome.summary);
  assert.equal(h.confirms.length, 1);
  assert.equal(h.confirms[0].risk, 'irreversible');
  assert.equal(h.confirms[0].countdownSec, null);
  assert.ok(h.confirms[0].facts.some((f) => f.label === 'To' && f.value === 'dana@example.com'));
  assert.equal(driver.front!.window.title, 'Inbox');
  // Append-only prompt: every call extends the previous one.
  for (let i = 1; i < pilot.calls.length; i++) {
    const prev = pilot.calls[i - 1].messages;
    assert.deepEqual(pilot.calls[i].messages.slice(0, prev.length), prev);
  }
  // The diff after the first turn is small and mentions the changed values.
  const second = pilot.calls[1].messages.at(-1)!.content as string;
  assert.match(second, /~ #1 textfield "To:" ="dana@example.com"/);
  assert.ok(second.length < 400, second);
});

test('declining a confirmation stops the task without sending', async () => {
  const driver = mailScene();
  const pilot = scriptedPilot(['> Send\npress #4', 'done "sent"']);
  const h = harness(driver, pilot, { approve: false });
  const outcome = await new TaskSession(h.deps, 'send it').run();
  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /declined/i);
  assert.equal(driver.calls.filter((c) => c.method === 'ax.perform').length, 0);
});

test('the floor refuses password managers and ends the task on a repeat', async () => {
  const driver = new MockDriver();
  driver.addApp({ info: { pid: 7, bundleId: 'com.1password.1password', name: '1Password', active: true, hidden: false }, window: { title: 'Vault' }, nodes: [{ id: 1, role: 'AXButton', label: 'Copy password' }] });
  const pilot = scriptedPilot(['> Copy\npress #1', '> Try again\npress #1', 'done "x"']);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'copy my bank password').run();
  assert.equal(outcome.ok, false);
  assert.equal(driver.calls.filter((c) => c.method === 'ax.perform').length, 0);
  // The pilot never saw the vault contents.
  assert.doesNotMatch(pilot.calls[0].messages[1].content as string, /Copy password/);
});

test('fast path opens an app with no model call', async () => {
  const driver = mailScene();
  const h = harness(driver, null);
  const outcome = await new TaskSession(h.deps, 'open com.apple.Safari').run();
  assert.equal(outcome.ok, true, outcome.summary);
  assert.equal(outcome.fastPath, 'open_app');
  assert.equal(driver.frontmost, 'com.apple.Safari');
});

test('real user activity pauses the task until resumed', async () => {
  const driver = mailScene();
  let session!: TaskSession;
  // After a takeover the rest of the planned turn is skipped: the screen may have changed. The model plans again.
  const pilot = scriptedPilot(['> Fill\nset #1 "a@b.c"\nwait 300\nset #2 "hi"', '> Subject\nset #2 "hi"', 'done "ok"']);
  const h = harness(driver, pilot);
  driver.apps.get('com.apple.mail')!.onSetValue = (node) => {
    if (node.id === 1) setTimeout(() => driver.emit('userActivity', { kind: 'mouse' }), 50);
  };
  session = new TaskSession(h.deps, 'fill it');
  const running = session.run();
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(session.isPaused, true);
  assert.equal(driver.apps.get('com.apple.mail')!.nodes[1].value, '');
  session.resume();
  const outcome = await running;
  assert.equal(outcome.ok, true);
  assert.equal(driver.apps.get('com.apple.mail')!.nodes[1].value, 'hi');
  assert.ok(h.events.some((e) => e.type === 'task.phase' && e.phase === 'paused'));
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /skipped: the user took over/);
});

/** A pilot whose first call waits until `release` is called (the model "thinking"). */
function slowFirstPilot(replies: string[]) {
  const calls: PilotCall[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reply = (text: string) => ({ text, reasoning: '', finishReason: 'stop', timings: { promptTokens: 1, promptEvaluated: 1, promptMs: 1, predictedTokens: 1, predictedMs: 1, totalMs: 1, firstTokenMs: 1 } });
  const pilot: Pilot = {
    vision: false,
    async complete(call) {
      calls.push({ ...call, messages: structuredClone(call.messages) });
      if (calls.length === 1) await gate;
      return reply(replies.shift() ?? 'fail "x"');
    },
  };
  return { pilot, calls, release: () => release() };
}

test('taking over the mouse while the model thinks pauses the task before its plan runs', async () => {
  const driver = mailScene();
  const p = slowFirstPilot(['> Fill\nset #1 "a@b.c"', '> Fill\nset #1 "x@y.z"', 'done "ok"']);
  const h = harness(driver, p.pilot);
  const session = new TaskSession(h.deps, 'fill it');
  const running = session.run();
  await new Promise((r) => setTimeout(r, 50));
  driver.emit('userActivity', { kind: 'mouse' });
  assert.equal(session.isPaused, true);
  p.release();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(driver.apps.get('com.apple.mail')!.nodes[0].value, '', 'nothing acted while paused');
  session.resume();
  const outcome = await running;
  assert.equal(outcome.ok, true, outcome.summary);
  // The plan made before the takeover was dropped; the next one ran on a fresh look.
  assert.equal(driver.apps.get('com.apple.mail')!.nodes[0].value, 'x@y.z');
});

test('speaking to a paused task resumes it with the new words', async () => {
  const driver = mailScene();
  const p = slowFirstPilot(['> Fill\nset #1 "a@b.c"', '> Subject\nset #2 "Q3"', 'done "ok"']);
  const h = harness(driver, p.pilot);
  const session = new TaskSession(h.deps, 'fill it');
  const running = session.run();
  await new Promise((r) => setTimeout(r, 50));
  driver.emit('userActivity', { kind: 'mouse' });
  assert.equal(session.isPaused, true);
  session.steer('make the subject Q3');
  assert.equal(session.isPaused, false);
  p.release();
  const outcome = await Promise.race([running, new Promise<null>((r) => setTimeout(() => r(null), 2000))]);
  assert.ok(outcome, 'the task did not stay stuck in pause');
  assert.equal(outcome.ok, true, outcome.summary);
  assert.equal(driver.apps.get('com.apple.mail')!.nodes[1].value, 'Q3');
  assert.ok(p.calls.some((c) => JSON.stringify(c.messages).includes('make the subject Q3')));
});

test('words said as the model replies "done" reach the model instead of being dropped', async () => {
  const driver = mailScene();
  let session!: TaskSession;
  const replies = ['done "Filled it in"', '> Subject\nset #2 "Q3"', 'done "Set the subject"'];
  const calls: PilotCall[] = [];
  const pilot: Pilot = {
    vision: false,
    async complete(call) {
      calls.push({ ...call, messages: structuredClone(call.messages) });
      // The user speaks just as the first reply completes (too late to abort it).
      if (calls.length === 1) session.steer('and make the subject Q3');
      const text = replies.shift() ?? 'fail "x"';
      return { text, reasoning: '', finishReason: 'stop', timings: { promptTokens: 1, promptEvaluated: 1, promptMs: 1, predictedTokens: 1, predictedMs: 1, totalMs: 1, firstTokenMs: 1 } };
    },
  };
  const h = harness(driver, pilot);
  session = new TaskSession(h.deps, 'fill it');
  const outcome = await session.run();
  assert.equal(outcome.ok, true, outcome.summary);
  assert.equal(outcome.summary, 'Set the subject');
  assert.equal(driver.apps.get('com.apple.mail')!.nodes[1].value, 'Q3');
  assert.deepEqual(session.takeUnheard(), []);
});

test('speaking during a fast-path task hands it to the model with the new words', async () => {
  const driver = mailScene();
  let session!: TaskSession;
  const pilot = scriptedPilot(['done "Opened Safari and YouTube"']);
  const h = harness(driver, pilot);
  session = new TaskSession(h.deps, 'open com.apple.Safari');
  // The user keeps talking while the app opens.
  const origCall = driver.call.bind(driver);
  let once = false;
  (driver as unknown as { call: typeof driver.call }).call = (async (method: string, params: unknown) => {
    const r = await origCall(method as never, params as never);
    if (!once && method === 'apps.open') {
      once = true;
      session.steer('and go to youtube');
    }
    return r;
  }) as typeof driver.call;
  const outcome = await session.run();
  assert.equal(outcome.fastPath, null);
  assert.equal(outcome.summary, 'Opened Safari and YouTube');
  assert.ok(JSON.stringify(pilot.calls[0].messages).includes('and go to youtube'));
});

test('words that arrive after a task ended are handed back, not lost', async () => {
  const driver = mailScene();
  const h = harness(driver, scriptedPilot(['done "ok"']));
  const session = new TaskSession(h.deps, 'say ok');
  await session.run();
  session.steer('now open mail');
  assert.deepEqual(session.takeUnheard(), ['now open mail']);
  session.steer('too late');
  assert.deepEqual(session.takeUnheard(), []);
});

test('stale and unknown ids are reported back to the pilot', async () => {
  const driver = mailScene();
  const pilot = scriptedPilot(['> Press\npress #99', 'done "gave up"']);
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'press it').run();
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /FAILED: there is no element #99/);
});

test('stop aborts promptly', async () => {
  const driver = mailScene();
  const pilot = scriptedPilot(['> Wait\nwait 5000', 'done "x"']);
  const h = harness(driver, pilot);
  const s = new TaskSession(h.deps, 'wait');
  const p = s.run();
  setTimeout(() => s.stop(), 100);
  const t = Date.now();
  const outcome = await p;
  assert.equal(outcome.ok, false);
  assert.ok(Date.now() - t < 2000);
  assert.ok(driver.calls.some((c) => c.method === 'task.end'));
});

test('an irreversible action batched after edits is confirmed against the edited state', async () => {
  const driver = mailScene();
  const pilot = scriptedPilot([
    '> Fill in and send\nset #1 "dana@example.com"\nset #2 "Running late"\npress #4',
    'done "Sent the email"',
  ]);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'email dana that I am running late').run();
  assert.equal(outcome.ok, true, outcome.summary);
  assert.equal(h.confirms.length, 1);
  // The card shows the values the same turn just filled in.
  assert.ok(h.confirms[0].facts.some((f) => f.label === 'To' && f.value === 'dana@example.com'), JSON.stringify(h.confirms[0].facts));
  assert.ok(h.confirms[0].facts.some((f) => f.label === 'Subject' && f.value === 'Running late'), JSON.stringify(h.confirms[0].facts));
  assert.equal(driver.front!.window.title, 'Inbox');
});

test('set on a row is refused with a hint', async () => {
  const driver = mailScene();
  driver.front!.nodes.push({ id: 9, role: 'AXRow', label: 'Inbox' });
  const pilot = scriptedPilot(['> Name it\nset #9 "Groceries"', 'fail "cannot"']);
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'rename the row').run();
  const turn2 = pilot.calls[1].messages.at(-1)!.content as string;
  assert.match(turn2, /#9 is a row, not a text field/);
});

test('speaking mid-task steers it: the model call in flight is dropped and the next one hears the user', async () => {
  const driver = mailScene();
  const calls: PilotCall[] = [];
  let session!: TaskSession;
  const replies = ['> Fill\nset #2 "Q4"', 'done "ok"'];
  const pilot: Pilot = {
    vision: false,
    async complete(call) {
      calls.push({ ...call, messages: structuredClone(call.messages) });
      if (calls.length === 1) {
        // The user talks while the first call is thinking.
        return new Promise((_resolve, reject) => {
          call.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          setTimeout(() => session.steer('make the subject Q3'), 5);
        });
      }
      const text = replies.shift() ?? 'fail "x"';
      return { text, reasoning: '', finishReason: 'stop', timings: { promptTokens: 1, promptEvaluated: 1, promptMs: 1, predictedTokens: 1, predictedMs: 1, totalMs: 1, firstTokenMs: 1 } };
    },
  };
  const h = harness(driver, pilot);
  session = new TaskSession(h.deps, 'fill in the subject');
  const outcome = await session.run();
  assert.equal(outcome.ok, true);
  const last = (m: PilotCall['messages']) => JSON.stringify(m.at(-1)?.content);
  assert.ok(last(calls[1].messages).includes('The user just said: \\"make the subject Q3\\"'), last(calls[1].messages));
  assert.ok(!last(calls[2].messages).includes('The user just said'), 'said once, not repeated');
});

function notesScene(): MockDriver {
  const d = new MockDriver();
  d.addApp({
    info: { pid: 60, bundleId: 'com.apple.Notes', name: 'Notes', active: true, hidden: false },
    window: { title: 'Notes' },
    nodes: [
      { id: 1, role: 'AXRow', label: 'Recipes', ignoresAXPress: true },
      { id: 2, role: 'AXButton', label: 'Show folders' },
      { id: 3, role: 'AXButton', label: 'Delete note', ignoresAXPress: true },
      { id: 4, role: 'AXStaticText', label: 'All iCloud' },
    ],
    onPress: (node, scene) => {
      const app = scene.front!;
      if (node.label === 'Recipes') app.window.title = 'Recipes';
      if (node.label === 'Show folders') app.nodes[3].label = 'Folders shown';
      if (node.label === 'Delete note') app.nodes.splice(3, 1);
    },
  });
  return d;
}

const performs = (d: MockDriver) => d.calls.filter((c) => c.method === 'ax.perform').map((c) => c.params as { id: number; click?: boolean });

test('a press that changes nothing is retried as a click in the same turn', async () => {
  const driver = notesScene();
  const pilot = scriptedPilot(['> Open Recipes\npress #1', 'done "opened"']);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'open my recipes folder').run();
  assert.equal(outcome.ok, true, outcome.summary);
  assert.equal(driver.front!.window.title, 'Recipes');
  assert.deepEqual(performs(driver).map((p) => [p.id, p.click ?? false]), [[1, false], [1, true]]);
  // One pilot turn did it, and the pilot is told a click was needed.
  assert.equal(pilot.calls.length, 2);
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /1\. ok: the press changed nothing, so Wayward clicked it/);
});

test('a press that works is not clicked again', async () => {
  const driver = notesScene();
  const pilot = scriptedPilot(['> Show folders\npress #2', 'done "shown"']);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'show folders').run();
  assert.equal(outcome.ok, true, outcome.summary);
  assert.deepEqual(performs(driver).map((p) => [p.id, p.click ?? false]), [[2, false]]);
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /~ #4 text "Folders shown"/);
});

test('a risky press that changes nothing is not clicked, only reported', async () => {
  const driver = notesScene();
  const pilot = scriptedPilot(['> Delete it\npress #3', 'done "x"']);
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'delete this note').run();
  assert.deepEqual(performs(driver).map((p) => [p.id, p.click ?? false]), [[3, false]]);
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /changed nothing visible; if it should have, click it instead/);
});

test('a press after another action in the same turn compares against a fresh read', async () => {
  const driver = notesScene();
  const pilot = scriptedPilot(['> Show folders, open Recipes\npress #2\npress #1', 'done "ok"']);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'open recipes').run();
  assert.equal(outcome.ok, true, outcome.summary);
  assert.equal(driver.front!.window.title, 'Recipes');
  assert.deepEqual(performs(driver).map((p) => [p.id, p.click ?? false]), [[2, false], [1, false], [1, true]]);
});

test('an id read from the app in front before an app switch is refused, not pressed in the old app', async () => {
  const driver = mailScene();
  driver.addApp({
    info: { pid: 60, bundleId: 'com.apple.finder', name: 'Finder', active: false, hidden: false },
    window: { title: 'Recents' },
    nodes: [{ id: 20, role: 'AXRow', label: 'Applications' }],
  });
  const pilot = scriptedPilot(['> Open Finder and send\nopen_app "com.apple.finder"\npress #4', 'done "stopped"']);
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'open finder and click applications').run();
  assert.equal(driver.frontmost, 'com.apple.finder');
  assert.equal(driver.calls.filter((c) => c.method === 'ax.perform').length, 0);
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /FAILED: #4 was read from another app, and Finder is in front now/);
});

test('a target scrolled out of its window is scrolled into view before it is drawn and pressed', async () => {
  const driver = new MockDriver();
  driver.addApp({
    info: { pid: 70, bundleId: 'com.apple.systempreferences', name: 'System Settings', active: true, hidden: false },
    window: { title: 'Settings', frame: [100, 200, 800, 600] },
    nodes: [
      { id: 1, role: 'AXRow', label: 'Displays', frame: [110, 120, 200, 24] }, // above the window
      { id: 2, role: 'AXRow', label: 'Sound', frame: [110, 300, 200, 24] },
    ],
    onAction: (node, action) => {
      if (action === 'ScrollToVisible') node.frame = [110, 220, 200, 24];
    },
  });
  const pilot = scriptedPilot(['> Open Displays\npress #1', 'done "opened"']);
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'open displays settings').run();
  const performs = driver.calls.filter((c) => c.method === 'ax.perform').map((c) => (c.params as { action?: string }).action ?? 'Press');
  assert.deepEqual(performs.slice(0, 2), ['ScrollToVisible', 'Press']);
  const boxes = h.events.filter((e) => e.type === 'overlay.highlight');
  assert.ok(boxes.length > 0);
  for (const b of boxes) assert.equal((b as { rect: number[] }).rect[1], 220);
});

test('pressing a whole window is refused with a hint', async () => {
  const driver = new MockDriver();
  driver.addApp({
    info: { pid: 60, bundleId: 'com.apple.finder', name: 'Finder', active: true, hidden: false },
    window: { title: 'Recents' },
    nodes: [{ id: 1, role: 'AXWindow', label: 'Recents' }, { id: 2, role: 'AXRow', label: 'Applications' }],
  });
  const pilot = scriptedPilot(['> Press\npress #1', 'done "x"']);
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'click it').run();
  assert.equal(driver.calls.filter((c) => c.method === 'ax.perform').length, 0);
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /is the whole window/);
});

test('find leaves out zero-size placeholders and says more are off screen', async () => {
  const driver = new MockDriver();
  driver.addApp({
    info: { pid: 70, bundleId: 'com.apple.systempreferences', name: 'System Settings', active: true, hidden: false },
    window: { title: 'Settings' },
    nodes: [{ id: 1, role: 'AXRow', label: 'Displays', frame: [0, 1117, 0, 0] }, { id: 2, role: 'AXButton', label: 'Displays help' }],
  });
  const pilot = scriptedPilot(['> Find\nfind "Displays"', 'done "x"']);
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'find displays').run();
  const fed = pilot.calls[1].messages.at(-1)!.content as string;
  assert.match(fed, /1 match \(1 more not on screen/);
  assert.doesNotMatch(fed, /#1 /);
});

test('when ScrollToVisible is refused, the list holding the row is scrolled toward it', async () => {
  const driver = new MockDriver();
  driver.addApp({
    info: { pid: 70, bundleId: 'com.apple.systempreferences', name: 'System Settings', active: true, hidden: false },
    window: { title: 'Settings', frame: [100, 200, 800, 600] },
    nodes: [
      { id: 5, role: 'AXOutline', label: 'Sidebar', frame: [100, 200, 220, 600] },
      { id: 1, role: 'AXRow', label: 'Displays', parent: 5, frame: [110, 120, 200, 24] },
    ],
    onAction: () => {
      throw new Error('ScrollToVisible failed: action unsupported');
    },
    onScroll: (node, direction, scene) => {
      if (node.id === 5 && direction === 'up') scene.front!.nodes.find((n) => n.id === 1)!.frame = [110, 260, 200, 24];
    },
  });
  const pilot = scriptedPilot(['> Open Displays\npress #1', 'done "opened"']);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'open displays settings').run();
  assert.equal(outcome.ok, true, outcome.summary);
  const scrolls = driver.calls.filter((c) => c.method === 'ax.scroll').map((c) => c.params);
  assert.deepEqual(scrolls[0], { id: 5, direction: 'up', amount: 3 });
  const presses = driver.calls.filter((c) => c.method === 'ax.perform' && !(c.params as { action?: string; click?: boolean }).action && !(c.params as { click?: boolean }).click);
  assert.equal(presses.length, 1);
  for (const b of h.events.filter((e) => e.type === 'overlay.highlight')) assert.equal((b as { rect: number[] }).rect[1], 260);
});

test('a row wider than its list is drawn clipped to the list', async () => {
  const driver = new MockDriver();
  driver.addApp({
    info: { pid: 80, bundleId: 'com.apple.finder', name: 'Finder', active: true, hidden: false },
    window: { title: 'Pictures', frame: [0, 0, 1200, 800] },
    nodes: [
      { id: 5, role: 'AXList', label: 'Items View', frame: [200, 100, 465, 600] },
      { id: 1, role: 'AXRow', label: 'Wallpaper', parent: 5, frame: [200, 150, 1013, 24] },
    ],
  });
  const pilot = scriptedPilot(['> Open it\npress #1', 'done "ok"']);
  const h = harness(driver, pilot);
  const outcome = await new TaskSession(h.deps, 'click the wallpaper folder').run();
  assert.equal(outcome.ok, true, outcome.summary);
  const box = h.events.find((e) => e.type === 'overlay.highlight') as { rect: number[] } | undefined;
  assert.deepEqual(box?.rect, [200, 150, 465, 24], JSON.stringify(h.events.filter((e) => e.type.startsWith('overlay') || e.type === 'task.step')));
  const cursor = h.events.find((e) => e.type === 'overlay.cursor') as { x: number } | undefined;
  assert.equal(cursor?.x, Math.round(200 + 465 / 2));
});

test('with "always send the screen" every turn carries one screenshot, and older ones are dropped', async () => {
  const driver = mailScene();
  const pilot = { ...scriptedPilot(['> Fill in To\nset #1 "dana@example.com"', '> Subject\nset #2 "Hi"', 'done "Filled in"']), vision: true };
  const h = harness(driver, pilot, { settings: { alwaysSendScreen: true } });
  const outcome = await new TaskSession(h.deps, 'start an email to dana').run();
  assert.equal(outcome.ok, true, outcome.summary);
  const images = (m: { content: unknown }) => (Array.isArray(m.content) ? m.content.filter((p: { type: string }) => p.type === 'image_url').length : 0);
  for (const call of pilot.calls) {
    const all = call.messages.reduce((n, m) => n + images(m), 0);
    assert.equal(all, 1, 'exactly one screenshot per call');
    assert.equal(images(call.messages.at(-1)!), 1, 'the screenshot is on the newest message');
  }
  assert.match(JSON.stringify(pilot.calls[0].messages[1].content), /A screenshot of the front window comes with this message/);
  // The system prompt does not change with the setting, so its cached KV is kept.
  const plain = scriptedPilot(['done "x"']);
  await new TaskSession(harness(mailScene(), { ...plain, vision: true }).deps, 'x').run();
  assert.equal(plain.calls[0].messages[0].content, pilot.calls[0].messages[0].content);
});

test('without the setting a vision pilot gets a screenshot only after look', async () => {
  const driver = mailScene();
  const pilot = { ...scriptedPilot(['> Fill in To\nset #1 "dana@example.com"', 'done "Filled in"']), vision: true };
  const h = harness(driver, pilot);
  await new TaskSession(h.deps, 'start an email to dana').run();
  assert.ok(pilot.calls.every((c) => c.messages.every((m) => typeof m.content === 'string')));
});

test('overheard talk the pilot calls "not for me" ends quietly; with the name it is never asked', async () => {
  const pilot = scriptedPilot(['done "not for me"']);
  const h = harness(mailScene(), pilot);
  const outcome = await new TaskSession(h.deps, 'did you see the game last night', { overheard: true }).run();
  assert.equal(outcome.ok, true);
  assert.equal(outcome.notForMe, true);
  assert.match(pilot.calls[0].messages.at(-1)!.content as string, /Heard without your name/);

  const named = scriptedPilot(['done "not for me"']);
  const h2 = harness(mailScene(), named);
  const outcome2 = await new TaskSession(h2.deps, 'did you see the game last night').run();
  assert.equal(outcome2.notForMe, undefined);
  assert.doesNotMatch(named.calls[0].messages.at(-1)!.content as string, /Heard without your name/);
});

test('cmd+q quits through the menu item bound to ⌘Q (Chrome ignores a tapped ⌘Q), and falls back to the keys', async () => {
  const prev = process.env.WAYWARD_PLATFORM;
  process.env.WAYWARD_PLATFORM = 'darwin';
  try {
    const chrome = (shortcuts?: Record<string, string>) => {
      const driver = new MockDriver();
      const quits: string[] = [];
      driver.addApp({
        info: { pid: 80, bundleId: 'com.google.Chrome', name: 'Google Chrome', active: true, hidden: false },
        window: { title: 'New Tab', frame: [0, 0, 1200, 800] },
        nodes: [{ id: 1, role: 'AXButton', label: 'Reload', frame: [10, 10, 20, 20] }],
        menuShortcuts: shortcuts,
        onMenu: (path) => void quits.push(`menu:${path.join(' > ')}`),
        onKeys: (combo) => void quits.push(`keys:${combo}`),
      });
      return { driver, quits };
    };

    const a = chrome({ q: 'Quit Google Chrome' });
    let h = harness(a.driver, scriptedPilot(['> Quit Chrome\nkey cmd+q', 'done "quit"']));
    let outcome = await new TaskSession(h.deps, 'quit chrome').run();
    assert.equal(outcome.ok, true, outcome.summary);
    assert.deepEqual(a.quits, ['menu:Quit Google Chrome']);
    // Still judged as the key: Quit is confirmed like any ⌘Q.
    assert.equal(h.confirms.length, 1);

    const b = chrome(undefined);
    h = harness(b.driver, scriptedPilot(['> Quit\nkey cmd+q', 'done "quit"']));
    outcome = await new TaskSession(h.deps, 'quit the app').run();
    assert.equal(outcome.ok, true, outcome.summary);
    assert.deepEqual(b.quits, ['keys:cmd+q']);
  } finally {
    if (prev === undefined) delete process.env.WAYWARD_PLATFORM;
    else process.env.WAYWARD_PLATFORM = prev;
  }
});

test('with a screen reader on, its navigation keys do not pause the task; the mouse still does', async () => {
  for (const [kind, paused] of [['key', false], ['mouse', true]] as const) {
    const driver = mailScene();
    const pilot = scriptedPilot(['> Fill\nset #1 "a@b.c"\nwait 300\nset #2 "hi"', 'done "ok"']);
    const h = harness(driver, pilot);
    driver.apps.get('com.apple.mail')!.onSetValue = (node) => {
      if (node.id === 1) setTimeout(() => driver.emit('userActivity', { kind }), 50);
    };
    const session = new TaskSession({ ...h.deps, screenReader: () => true }, 'fill it');
    const running = session.run();
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(session.isPaused, paused, kind);
    if (paused) session.resume();
    assert.equal((await running).ok, true, kind);
  }
});

test('a bad reply now and then between good turns does not end the task; three in a row do', async () => {
  const pilot = scriptedPilot(['oops', '> Subject\nset #2 "Q3"', 'oops', '> Subject\nset #2 "Q4"', 'oops', 'done "Set the subject"']);
  const h = harness(mailScene(), pilot);
  const ok = await new TaskSession(h.deps, 'fill in the subject').run();
  assert.equal(ok.ok, true, ok.summary);
  const bad = await new TaskSession(harness(mailScene(), scriptedPilot(['oops', 'oops', 'oops'])).deps, 'fill in the subject').run();
  assert.equal(bad.summary, 'The model kept producing invalid actions.');
});

test('actions past the per-turn limit are reported as not run', async () => {
  const pilot = scriptedPilot(['> Fill\nset #2 "a"\nset #2 "b"\nset #2 "c"\nset #2 "d"\nset #2 "e"', 'done "x"']);
  const h = harness(mailScene(), pilot);
  await new TaskSession(h.deps, 'fill it').run();
  assert.match(pilot.calls[1].messages.at(-1)!.content as string, /Not run: .*set #2 "e"/);
});
