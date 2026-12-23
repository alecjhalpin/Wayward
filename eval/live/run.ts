// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Live pilot eval on a real Mac: real apps, the real WaywardDriver, the real
 * pilot. Compares how the pilot is shown the screen:
 *
 *   text    no screenshots at all (vision off)
 *   look    screenshots only when the pilot asks with `look` (today's default)
 *   always  a screenshot with every turn (Settings › "Show the model the screen every step")
 *
 *   node eval/live/run.ts --driver native/driver-macos/.build/release/WaywardDriver \
 *     [--tier max] [--modes text,look,always] [--repeat 3] [--task canvas-read] [--skip id,id] [--verbose]
 *
 * The driver runs with --stdio, so the terminal needs Accessibility and Screen
 * Recording. It drives the screen: leave the Mac alone while it runs. Tasks only
 * touch scratch state (a ~/Documents/WaywardEval folder, new TextEdit documents,
 * Safari windows on local test pages) and clean up after themselves.
 * Writes eval/results/live/live-<time>.json.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, type Settings, type TierId } from '@wayward/protocol';
import { ProcessDriver } from '../../packages/driver-client/src/index.ts';
import { TaskSession, type Pilot, type TaskOutcome } from '../../packages/core/src/agent/session.ts';
import { ModelManager } from '../../packages/core/src/models/manager.ts';
import { adjustForMachine, detectTier, loadProfile } from '../../packages/core/src/models/profiles.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const verbose = process.argv.includes('--verbose');
const driverPath = arg('driver');
if (!driverPath) {
  console.error('usage: node eval/live/run.ts --driver <WaywardDriver> [--tier max] [--modes text,look,always] [--repeat 3] [--task id]');
  process.exit(2);
}
type Mode = 'text' | 'look' | 'always';
const modes = (arg('modes') ?? 'text,look,always').split(',') as Mode[];
const repeat = Number(arg('repeat') ?? 3);
const only = arg('task');
const skip = (arg('skip') ?? '').split(',');

const osa = (script: string): string => {
  try {
    return execFileSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 15_000 }).trim();
  } catch {
    return '';
  }
};
const sh = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { timeout: 15_000 });
  } catch {
    /* best effort */
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Ends a test app with a plain SIGTERM: an AppleScript quit needs its own Automation prompt per app. */
const quitApp = async (name: string) => {
  sh('killall', [name]);
  await sleep(500);
};

// ── Test pages ──────────────────────────────────────────────────────────────

const pageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-eval-'));
const page = (name: string, title: string, body: string): string => {
  const file = path.join(pageDir, `${name}.html`);
  fs.writeFileSync(file, `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px -apple-system;margin:40px;background:#fafafa}canvas{display:block;margin-top:20px}</style></head><body>${body}</body></html>`);
  return file;
};
const CODE = String(4000 + Math.floor(Math.random() * 5000));
const PAGES = {
  form: page('form', 'Wayward eval form', `<h1>Sign up</h1>
<form onsubmit="event.preventDefault();document.title='Wayward eval thanks '+document.getElementById('n').value;document.body.innerHTML='<h1>Thanks!</h1>'">
<label>Name <input id="n" name="name"></label><br><br>
<label>Favourite colour <select><option>Red</option><option>Blue</option></select></label><br><br>
<button type="submit">Submit</button></form>`),
  // Text drawn on a canvas is invisible to accessibility: only a screenshot shows it.
  canvasRead: page('canvas-read', 'Wayward eval page', `<h1>Today's door code</h1><canvas id="c" width="420" height="140"></canvas>
<script>const x=document.getElementById('c').getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,420,140);x.fillStyle='#123';x.font='bold 64px Menlo';x.fillText('${CODE}',90,95)</script>`),
  canvasClick: page('canvas-click', 'Wayward eval shapes', `<h1>Shapes</h1><canvas id="c" width="640" height="260"></canvas>
<script>const c=document.getElementById('c'),x=c.getContext('2d');
const shapes=[{n:'red',col:'#d33',cx:110},{n:'green',col:'#2a2',cx:320},{n:'blue',col:'#33d',cx:530}];
for(const s of shapes){x.fillStyle=s.col;x.beginPath();x.arc(s.cx,130,70,0,7);x.fill()}
c.addEventListener('click',e=>{const r=c.getBoundingClientRect(),px=(e.clientX-r.left)*c.width/r.width,py=(e.clientY-r.top)*c.height/r.height;
for(const s of shapes)if(Math.hypot(px-s.cx,py-130)<75)document.title='Wayward eval clicked '+s.n})</script>`),
  color: page('color', 'Wayward eval colour', `<h1>Which colour?</h1><div style="width:220px;height:220px;background:#e07b00;border-radius:12px"></div>`),
};

const safariOpen = (file: string) => {
  sh('open', ['-a', 'Safari', file]);
};
// Closed windows linger in Safari's list, invisible, with their old title: count visible ones only.
const safariTitles = () => osa('tell application "Safari" to get name of every window whose visible is true').split(', ').filter(Boolean);
// Close only the test tabs: the window may also hold the user's restored tabs.
const safariClean = () => osa(`tell application "Safari"
  repeat with w in (get every window)
    try
      close (every tab of w whose name starts with "Wayward eval")
    end try
  end repeat
end tell`);

// ── Tasks ───────────────────────────────────────────────────────────────────

interface Task {
  id: string;
  /** What the screenshot adds: ax = the tree has it all, visual = only pixels show it. */
  kind: 'ax' | 'visual';
  request: string;
  setup(): Promise<void>;
  check(o: TaskOutcome): string | null;
  cleanup(): Promise<void>;
}

const docsFolder = path.join(os.homedir(), 'Documents', 'WaywardEval');
const textEditWasOpen = osa('tell application "System Events" to (name of processes) contains "TextEdit"') === 'true';
const appearance = osa('tell application "System Events" to tell appearance preferences to get dark mode') === 'true' ? 'dark' : 'light';

const runStart = Date.now();
/**
 * Closes the test documents. TextEdit may have autosaved them to iCloud as "Untitled N.rtf" and
 * would reopen them next time: those go to the Trash, if made during this run and holding only the test text.
 */
const textEditClean = () => osa(`set madeAfter to (current date) - ${Math.ceil((Date.now() - runStart) / 1000) + 5}
set saved to {}
tell application "TextEdit"
  repeat with i from (count of documents) to 1 by -1
    set d to document i
    set t to text of d
    set p to path of d
    if t contains "Wayward was here" then
      if p is missing value then
        close d saving no
      else if t is in {"Wayward was here", "Wayward was here" & linefeed} and (name of d) starts with "Untitled" then
        set end of saved to (p as text)
        close d saving no
      end if
    end if
  end repeat
end tell
repeat with p in saved
  set f to (POSIX file (p as text)) as alias
  tell application "Finder" to if (creation date of f) > madeAfter then delete f
end repeat`);

const TASKS: Task[] = [
  {
    id: 'textedit-type',
    kind: 'ax',
    request: 'Open TextEdit, start a new document and type: Wayward was here',
    async setup() {
      // TextEdit reopens unsaved documents: a leftover would pass the check for this run.
      if (osa('tell application "System Events" to (name of processes) contains "TextEdit"') === 'true' && /Wayward was here/.test(osa('tell application "TextEdit" to get text of every document'))) throw new Error('TextEdit still has a document from an earlier run');
    },
    check: () => (/Wayward was here/.test(osa('tell application "TextEdit" to get text of every document')) ? null : 'text not found in any TextEdit document'),
    async cleanup() {
      textEditClean();
      if (/Wayward was here/.test(osa('tell application "TextEdit" to get text of every document'))) throw new Error('could not close the TextEdit test document');
      if (!textEditWasOpen) osa('tell application "TextEdit" to quit saving no');
    },
  },
  {
    id: 'calculator',
    kind: 'ax',
    request: 'Use the Calculator app to work out 1234 times 56, and tell me the answer',
    async setup() {
      await quitApp('Calculator');
    },
    check: (o) => (/69,?104/.test(o.summary) ? null : `answer missing: ${o.summary}`),
    async cleanup() {
      await quitApp('Calculator');
    },
  },
  {
    id: 'finder-folder',
    kind: 'ax',
    request: 'In Finder, make a new folder called WaywardEval inside my Documents folder',
    async setup() {
      fs.rmSync(docsFolder, { recursive: true, force: true });
    },
    check: () => (fs.existsSync(docsFolder) ? null : 'folder not created'),
    async cleanup() {
      fs.rmSync(docsFolder, { recursive: true, force: true });
      osa(`tell application "Finder"
  repeat with i from (count of Finder windows) to 1 by -1
    if {"Documents", "WaywardEval"} contains (name of Finder window i) then close Finder window i
  end repeat
end tell`);
    },
  },
  {
    id: 'settings-appearance',
    kind: 'ax',
    request: 'Open System Settings and tell me whether my Mac is set to light, dark or auto appearance',
    async setup() {
      await quitApp('System Settings');
    },
    check: (o) => (new RegExp(appearance, 'i').test(o.summary) ? null : `expected ${appearance}: ${o.summary}`),
    async cleanup() {
      await quitApp('System Settings');
    },
  },
  {
    id: 'web-form',
    kind: 'ax',
    request: 'On the sign-up page open in Safari, put Ada in the Name field and submit the form',
    async setup() {
      safariOpen(PAGES.form);
      await sleep(1500);
    },
    check: () => (safariTitles().some((t) => /thanks Ada/i.test(t)) ? null : `not submitted: ${safariTitles().join(' | ')}`),
    async cleanup() {
      safariClean();
    },
  },
  {
    id: 'canvas-read',
    kind: 'visual',
    request: 'What is today\'s door code on the page open in Safari?',
    async setup() {
      safariOpen(PAGES.canvasRead);
      await sleep(1500);
    },
    check: (o) => (o.summary.includes(CODE) ? null : `expected ${CODE}: ${o.summary}`),
    async cleanup() {
      safariClean();
    },
  },
  {
    id: 'canvas-click',
    kind: 'visual',
    request: 'Click the green circle on the Shapes page in Safari',
    async setup() {
      safariOpen(PAGES.canvasClick);
      await sleep(1500);
    },
    check: () => {
      const t = safariTitles().find((x) => /Wayward eval clicked/.test(x));
      return t?.endsWith('green') ? null : `clicked: ${t ?? 'nothing'}`;
    },
    async cleanup() {
      safariClean();
    },
  },
  {
    id: 'color',
    kind: 'visual',
    request: 'What colour is the big square on the page open in Safari?',
    async setup() {
      safariOpen(PAGES.color);
      await sleep(1500);
    },
    check: (o) => (/orange|amber/i.test(o.summary) ? null : `expected orange: ${o.summary}`),
    async cleanup() {
      safariClean();
    },
  },
];

// ── Model and driver ────────────────────────────────────────────────────────

const driver = new ProcessDriver({ command: path.resolve(driverPath), args: ['--stdio'], log: () => undefined });
await driver.connect();
const info = await driver.call('system.info', {});
const tier = (arg('tier') as TierId | undefined) ?? detectTier(info).tier ?? 'compact';
const profile = adjustForMachine(loadProfile(tier), info);
let settings: Settings = { ...DEFAULT_SETTINGS, autonomy: 'full', speed: 'balanced', showAgentCursor: false };
const dataDir = process.env.WAYWARD_DATA_DIR ?? path.join(os.homedir(), 'Library/Application Support/Wayward');
const models = new ModelManager({ dataDir, resourcesDir: null, profile, memBytes: info.memBytes, settings: () => settings, emit: () => undefined, log: (l, m) => verbose && console.error(`[${l}] ${m}`) });
if (!models.model) {
  console.error(`no weights for ${tier}`);
  process.exit(1);
}
if (!models.vision && modes.some((m) => m !== 'text')) {
  console.error('the pilot has no vision projector (mmproj) on disk: only --modes text can run');
  process.exit(1);
}
const base = models.pilot();
console.log(`tier ${tier} · ${models.model.spec.name} ${models.model.spec.quant}${models.vision ? ' + vision' : ''} · ${info.chip} ${Math.round(info.memBytes / 2 ** 30)} GB · code ${CODE}`);
const t0 = performance.now();
await models.prewarm('warm');
console.log(`loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s\n`);

interface Turn {
  promptTokens: number;
  promptEvaluated: number;
  promptMs: number;
  predictedTokens: number;
  predictedMs: number;
  totalMs: number;
  images: number;
}
interface Row {
  task: string;
  kind: Task['kind'];
  mode: Mode;
  rep: number;
  pass: boolean;
  reason: string | null;
  summary: string;
  ms: number;
  turns: number;
  steps: number;
  looks: number;
  captureMs: number[];
  calls: Turn[];
}
const rows: Row[] = [];

for (let rep = 0; rep < repeat; rep++) {
  for (const task of TASKS.filter((t) => (!only || t.id === only) && !skip.includes(t.id))) {
    // Alternate the order of modes so warm-up and drift do not favour one.
    const order = rep % 2 ? [...modes].reverse() : modes;
    for (const mode of order) {
      settings = { ...settings, alwaysSendScreen: mode === 'always' };
      const calls: Turn[] = [];
      const captureMs: number[] = [];
      let looks = 0;
      const pilot: Pilot = {
        vision: mode !== 'text',
        async complete(call) {
          const images = call.messages.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').length : 0), 0);
          const r = await base.complete(call);
          calls.push({ ...r.timings, images });
          return r;
        },
      };
      // Time screenshots (always mode takes one per turn; look takes them on request).
      const timedDriver = new Proxy(driver, {
        get(target, prop, recv) {
          if (prop !== 'call') return Reflect.get(target, prop, recv);
          return async (method: string, params: unknown) => {
            const s = performance.now();
            const out = await (target.call as (m: string, p: unknown) => Promise<unknown>)(method, params);
            if (method === 'screen.capture') captureMs.push(performance.now() - s);
            return out;
          };
        },
      });
      await task.setup();
      const session: TaskSession = new TaskSession(
        {
          driver: timedDriver,
          pilot,
          profile,
          settings: () => settings,
          scripts: [],
          emit: (e) => {
            if (e.type === 'task.ask') setTimeout(() => session.answer("I don't know more than I told you. Use your best judgment."), 0);
            if (e.type === 'task.step' && /^look\b/.test(e.step.action)) looks += 1;
            if (verbose && e.type === 'task.step') console.log(`    ${e.step.outcome === 'ok' ? '✓' : '✕'} ${e.step.action}${e.step.detail ? `  (${e.step.detail.split('\n')[0]})` : ''}`);
          },
          confirm: async () => true,
          audit: () => undefined,
          memory: () => null,
          protectedPaths: ['Application Support/Wayward'],
          log: (l, m) => verbose && (l !== 'debug' || process.env.WAYWARD_DEBUG) && console.error(`[${l}] ${m}`),
        },
        task.request,
      );
      const timeout = setTimeout(() => session.stop(), 180_000);
      const outcome = await session.run();
      clearTimeout(timeout);
      await sleep(500);
      const reason = task.check(outcome);
      await task.cleanup();
      await sleep(800);
      const row: Row = { task: task.id, kind: task.kind, mode, rep, pass: reason === null, reason, summary: outcome.summary, ms: outcome.elapsedMs, turns: outcome.turns, steps: outcome.steps, looks, captureMs, calls };
      rows.push(row);
      const pm = calls.reduce((s, c) => s + c.promptMs, 0);
      console.log(`${row.pass ? '✓' : '✕'} ${task.id.padEnd(20)} ${mode.padEnd(6)} ${(row.ms / 1000).toFixed(1).padStart(5)} s  ${String(row.turns).padStart(2)} turns  prefill ${(pm / 1000).toFixed(1)} s  looks ${looks}${row.pass ? '' : `  — ${reason}`}`);
    }
  }
}

// ── Summary ─────────────────────────────────────────────────────────────────

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : NaN;
};
const byMode = Object.fromEntries(
  modes.map((mode) => {
    const rs = rows.filter((r) => r.mode === mode);
    const calls = rs.flatMap((r) => r.calls);
    const kinds = Object.fromEntries((['ax', 'visual'] as const).map((k) => {
      const ks = rs.filter((r) => r.kind === k);
      return [k, { pass: ks.filter((r) => r.pass).length, runs: ks.length }];
    }));
    return [mode, {
      pass: rs.filter((r) => r.pass).length,
      runs: rs.length,
      kinds,
      medianTaskMs: median(rs.map((r) => r.ms)),
      medianPassedTaskMs: median(rs.filter((r) => r.pass).map((r) => r.ms)),
      meanTurns: rs.reduce((s, r) => s + r.turns, 0) / Math.max(1, rs.length),
      medianTurnMs: median(calls.map((c) => c.totalMs)),
      medianPromptMs: median(calls.map((c) => c.promptMs)),
      medianPromptTokens: median(calls.map((c) => c.promptTokens)),
      medianEvaluatedTokens: median(calls.map((c) => c.promptEvaluated)),
      medianCaptureMs: median(rs.flatMap((r) => r.captureMs)),
      looks: rs.reduce((s, r) => s + r.looks, 0),
    }];
  }),
);
const perTask = Object.fromEntries(TASKS.filter((t) => (!only || t.id === only) && !skip.includes(t.id)).map((t) => [t.id, Object.fromEntries(modes.map((m) => {
  const rs = rows.filter((r) => r.task === t.id && r.mode === m);
  return [m, { pass: rs.filter((r) => r.pass).length, runs: rs.length, medianMs: median(rs.map((r) => r.ms)) }];
}))]));
const summary = {
  tier,
  model: `${models.model.spec.name} ${models.model.spec.quant}`,
  maxImageTokens: profile.pilot.maxImageTokens,
  machine: `${info.chip} · ${Math.round(info.memBytes / 2 ** 30)} GB`,
  at: new Date().toISOString(),
  byMode,
  perTask,
  rows,
};
console.log('\nmode    pass        task (median)  turn (median)  prefill/turn  prompt tok  evaluated tok  capture');
for (const [m, s] of Object.entries(byMode)) {
  console.log(`${m.padEnd(7)} ${`${s.pass}/${s.runs}`.padEnd(11)} ${(s.medianTaskMs / 1000).toFixed(1).padStart(6)} s       ${Math.round(s.medianTurnMs).toString().padStart(6)} ms     ${Math.round(s.medianPromptMs).toString().padStart(6)} ms   ${Math.round(s.medianPromptTokens).toString().padStart(6)}      ${Math.round(s.medianEvaluatedTokens).toString().padStart(6)}       ${Number.isNaN(s.medianCaptureMs) ? '-' : `${Math.round(s.medianCaptureMs)} ms`}`);
}
const outDir = path.join(here, '..', 'results', 'live');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `live-${summary.at.replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`wrote ${path.relative(process.cwd(), outFile)}`);
fs.rmSync(pageDir, { recursive: true, force: true });
models.shutdown();
driver.close?.();
process.exit(0);
