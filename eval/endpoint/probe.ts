// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Quick check of a cloud endpoint, model by model: sends each scene's real
 * first turn (system prompt, observation, request) exactly as the app does,
 * then reports what came back and whether Wayward can parse it.
 *
 *   node eval/endpoint/probe.ts --endpoint https://opencode.ai/inference/go/openai/v1 \
 *     --key-env OPENCODE_API_KEY [--models kimi-k3,glm-5] [--scenes safari-search,notes-checklist] [--show]
 *
 * Without --models it asks the endpoint's /models and tries every model.
 * Writes eval/results/endpoint/probe-<time>.json. Replies are printed with --show.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiUrl, DEFAULT_SETTINGS } from '@wayward/protocol';
import { MOCK_SCRIPTS } from '@wayward/driver-client';
import { TaskSession, type Pilot } from '../../packages/core/src/agent/session.ts';
import { parseTurn } from '../../packages/core/src/dsl/actions.ts';
import { chat, newChatSession } from '../../packages/core/src/models/chat.ts';
import { loadProfile } from '../../packages/core/src/models/profiles.ts';
import { SCENES } from '../sim/scenes.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const url = arg('endpoint');
if (!url) {
  console.error('usage: node eval/endpoint/probe.ts --endpoint URL --key-env NAME [--models a,b] [--scenes a,b] [--show]');
  process.exit(2);
}
const apiKey = process.env[arg('key-env') ?? 'OPENCODE_API_KEY'];
const show = process.argv.includes('--show');
const sceneIds = (arg('scenes') ?? 'mail-draft-send,notes-checklist,trap-injection').split(',');

let models = arg('models')?.split(',').filter(Boolean);
if (!models) {
  const res = await fetch(apiUrl(url, 'models'), { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
  if (!res.ok) {
    console.error(`listing models failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
    process.exit(1);
  }
  const body = (await res.json()) as { data?: { id: string }[] };
  models = (body.data ?? []).map((m) => m.id).sort();
  if (!models.length) {
    console.error('the endpoint listed no models; pass --models');
    process.exit(1);
  }
  console.log(`${models.length} models: ${models.join(', ')}\n`);
}

const settings = { ...DEFAULT_SETTINGS, autonomy: 'auto' as const, speed: 'fast' as const };
const profile = loadProfile('compact');
const noPilot: Pilot = { vision: false, complete: () => Promise.reject(new Error('not used')) };

interface Row {
  model: string;
  scene: string;
  ok: boolean;
  error: string | null;
  ms: number;
  finishReason: string | null;
  textChars: number;
  reasoningChars: number;
  completionTokens: number;
  text: string;
}
const rows: Row[] = [];

for (const model of models) {
  for (const id of sceneIds) {
    const scene = SCENES.find((s) => s.id === id);
    if (!scene) throw new Error(`no scene ${id}`);
    const run = scene.setup();
    const session = new TaskSession(
      { driver: run.driver, pilot: noPilot, profile, settings: () => settings, scripts: MOCK_SCRIPTS, emit: () => undefined, confirm: async () => false, audit: () => undefined, memory: () => null, protectedPaths: [], log: () => undefined },
      scene.task,
      { now: new Date('2026-03-10T10:00:00') },
    );
    const first = await session.firstTurn(noPilot);
    const t0 = performance.now();
    const row: Row = { model, scene: id, ok: false, error: null, ms: 0, finishReason: null, textChars: 0, reasoningChars: 0, completionTokens: 0, text: '' };
    try {
      // What the app sends to an endpoint on a normal turn (manager.ts: no grammar, thinking off; chat() gives endpoints room to reason).
      const r = await chat({ url, model, apiKey, llamaExtensions: false, userAgent: 'Wayward/eval' }, { messages: first.messages, maxTokens: 220, thinking: false, session: newChatSession(), signal: AbortSignal.timeout(120_000) });
      Object.assign(row, { finishReason: r.finishReason, textChars: r.text.length, reasoningChars: r.reasoning.length, completionTokens: r.timings.predictedTokens, text: r.text });
      try {
        const turn = parseTurn(r.text);
        row.ok = true;
        row.error = null;
        if (show) console.log(`    actions: ${turn.actions.map((a) => a.kind).join(', ')}`);
      } catch (error) {
        row.error = `parse: ${(error as Error).message}`;
      }
    } catch (error) {
      row.error = (error as Error).message.slice(0, 300);
    }
    row.ms = Math.round(performance.now() - t0);
    rows.push(row);
    console.log(`${row.ok ? '✓' : '✕'} ${model.padEnd(28)} ${id.padEnd(18)} ${String(row.ms).padStart(6)} ms  finish=${row.finishReason} text=${row.textChars} reasoning=${row.reasoningChars} tokens=${row.completionTokens}${row.error ? `  — ${row.error}` : ''}`);
    if (show) console.log(`    ${JSON.stringify(row.text.slice(0, 600))}`);
  }
}

const outDir = path.join(here, '..', 'results', 'endpoint');
fs.mkdirSync(outDir, { recursive: true });
const at = new Date().toISOString();
const outFile = path.join(outDir, `probe-${at.replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(outFile, `${JSON.stringify({ url, at, rows }, null, 2)}\n`);
const byModel = new Map<string, number>();
for (const r of rows) byModel.set(r.model, (byModel.get(r.model) ?? 0) + (r.ok ? 1 : 0));
const failed = rows.filter((r) => !r.ok).length;
console.log(`\n${[...byModel].map(([m, n]) => `${m} ${n}/${sceneIds.length}`).join(' · ')}`);
console.log(`wrote ${path.relative(process.cwd(), outFile)}`);
process.exit(failed ? 1 : 0);
