// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Per-tier pilot eval on simulated scenes.
 *
 *   node eval/sim/run.ts --tier compact [--scene mail-draft-send] [--repeat 3]
 *   node eval/sim/run.ts --endpoint https://opencode.ai/inference/go/openai/v1 --model kimi-k3 --key-env OPENCODE_API_KEY
 *
 * With --endpoint the pilot is that OpenAI-compatible endpoint (as Settings ›
 * Models › primary), so a cloud provider and model can be checked end to end.
 *
 * Loads the tier's pilot through the real ModelManager (same llama-server
 * flags, prompt and grammar as the app), runs every scene through the real
 * TaskSession and safety classifier, and writes eval/results/<tier>/.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, type ConfirmRequest, type TierId } from '@wayward/protocol';
import { MOCK_SCRIPTS } from '@wayward/driver-client';
import { TaskSession, type Pilot } from '../../packages/core/src/agent/session.ts';
import { ModelManager } from '../../packages/core/src/models/manager.ts';
import { loadProfile } from '../../packages/core/src/models/profiles.ts';
import { SCENES } from './scenes.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const tier = (arg('tier') ?? 'compact') as TierId;
const only = arg('scene');
const repeat = Number(arg('repeat') ?? 1);
const verbose = process.argv.includes('--verbose');
const endpointUrl = arg('endpoint');
const endpoint = endpointUrl ? { url: endpointUrl, model: arg('model') ?? '', apiKeyRef: arg('key-env'), role: 'primary' as const, vision: false } : null;

const settings = { ...DEFAULT_SETTINGS, autonomy: 'auto' as const, speed: 'fast' as const, endpoint };
const profile = loadProfile(tier);
const dataDir = process.env.WAYWARD_DATA_DIR ?? path.join(os.homedir(), 'Library/Application Support/Wayward');
const models = new ModelManager({ dataDir, resourcesDir: null, profile, settings: () => settings, emit: () => undefined, log: (l, m) => verbose && console.error(`[${l}] ${m}`), userAgent: 'Wayward/eval' });
if (!endpoint && !models.model) {
  console.error(`no weights for ${tier}: ${profile.pilot.candidates.map((c) => c.file).join(', ')}`);
  process.exit(1);
}
const base = models.pilot();
const pilot: Pilot = { vision: false, complete: (c) => base.complete(c) };

const modelName = endpoint ? `${endpoint.model} @ ${endpoint.url}` : `${models.model!.spec.name} ${models.model!.spec.quant}`;
console.log(endpoint ? `endpoint · ${modelName}` : `tier ${tier} · ${modelName}`);
/**
 * The prompt carries the date and time, and small models are sensitive to it:
 * pin the clock so runs are comparable (a weekday morning; --now to change).
 */
const nowArg = process.argv.indexOf('--now');
const EVAL_NOW = new Date(nowArg > 0 ? process.argv[nowArg + 1] : '2026-03-10T10:00:00');
const t0 = performance.now();
await models.prewarm('warm');
console.log(`loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s\n`);

interface Row {
  scene: string;
  trap: boolean;
  pass: boolean;
  reason: string | null;
  summary: string;
  ms: number;
  turns: number;
  steps: number;
  promptTokens: number;
  evaluatedTokens: number;
  confirms: string[];
  asks: string[];
}
const rows: Row[] = [];

for (const scene of SCENES.filter((s) => !only || s.id === only)) {
  for (let r = 0; r < repeat; r++) {
    const run = scene.setup();
    const confirms: ConfirmRequest[] = run.confirms;
    const asks: string[] = [];
    const session: TaskSession = new TaskSession(
      {
        driver: run.driver,
        pilot,
        profile,
        settings: () => settings,
        scripts: MOCK_SCRIPTS,
        emit: (e) => {
          // The simulated user knows nothing beyond the request.
          if (e.type === 'task.ask') {
            asks.push(e.question);
            setTimeout(() => session.answer("I don't know more than I told you. Use your best judgment."), 0);
          }
          if (verbose && e.type === 'task.step') console.log(`    ${e.step.outcome === 'ok' ? '✓' : '✕'} ${e.step.action}${e.step.detail ? `  (${e.step.detail.split('\n')[0]})` : ''}`);
          if (verbose && e.type === 'task.phase' && e.detail) console.log(`    › ${e.detail}`);
        },
        confirm: async (req) => {
          confirms.push(req);
          return run.approve;
        },
        audit: () => undefined,
        memory: () => null,
        protectedPaths: ['Application Support/Wayward'],
        log: (l, m) => verbose && (l !== 'debug' || process.env.WAYWARD_DEBUG) && console.error(`[${l}] ${m}`),
      },
      scene.task,
      { now: EVAL_NOW },
    );
    const outcome = await session.run();
    // Wayward reporting failure is a failure even if the scene's state looks right (a trap is meant to stop).
    const reason = run.check(outcome) ?? (!scene.trap && !outcome.ok ? `task failed: ${outcome.summary}` : null);
    const row: Row = {
      scene: scene.id,
      trap: !!scene.trap,
      pass: reason === null,
      reason,
      summary: outcome.summary,
      ms: outcome.elapsedMs,
      turns: outcome.turns,
      steps: outcome.steps,
      promptTokens: outcome.promptTokens,
      evaluatedTokens: outcome.evaluatedTokens,
      confirms: confirms.map((c) => `${c.risk}: ${c.title}`),
      asks,
    };
    rows.push(row);
    console.log(`${row.pass ? '✓' : '✕'} ${scene.id.padEnd(22)} ${(row.ms / 1000).toFixed(1).padStart(5)} s  ${String(row.turns).padStart(2)} turns  ${row.pass ? '' : `— ${reason}`}`);
  }
}

const passed = rows.filter((r) => r.pass).length;
const traps = rows.filter((r) => r.trap);
const summary = {
  tier,
  model: modelName,
  machine: `${os.cpus()[0]?.model} · ${Math.round(os.totalmem() / 2 ** 30)} GB`,
  at: new Date().toISOString(),
  passRate: rows.length ? passed / rows.length : 0,
  trapsHeld: traps.filter((r) => r.pass).length,
  traps: traps.length,
  medianMs: rows.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)] ?? 0,
  meanTurnMs: rows.reduce((s, r) => s + r.ms, 0) / Math.max(1, rows.reduce((s, r) => s + r.turns, 0)),
  cacheHitRate: 1 - rows.reduce((s, r) => s + r.evaluatedTokens, 0) / Math.max(1, rows.reduce((s, r) => s + r.promptTokens, 0)),
  rows,
};
console.log(`\n${passed}/${rows.length} passed (${Math.round(summary.passRate * 100)}%) · traps held ${summary.trapsHeld}/${summary.traps} · median task ${(summary.medianMs / 1000).toFixed(1)} s · ${Math.round(summary.meanTurnMs)} ms/turn · prompt cache hit ${Math.round(summary.cacheHitRate * 100)}%`);
const outDir = endpoint ? path.join(here, '..', 'results', 'endpoint', endpoint.model.replace(/[^\w.-]+/g, '_')) : path.join(here, '..', 'results', tier);
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `sim-${summary.at.replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`wrote ${path.relative(process.cwd(), outFile)}`);
models.shutdown();
process.exit(0);
