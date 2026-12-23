// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
// These tests check the macOS behaviour; they run the same on any OS (see windows.test.ts for Windows).
process.env.WAYWARD_PLATFORM ??= 'darwin';
// Only the test's own model folder: models already on this machine must not count.
process.env.WAYWARD_MODEL_ROOTS = '';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadFailureReason } from '../src/models/llama.ts';
import { shardFiles } from '../src/models/locate.ts';
import { ModelManager } from '../src/models/manager.ts';
import type { TierId } from '@wayward/protocol';
import { defaultProfilesDir, fitsMachine, loadProfile, TIERS, type Profile } from '../src/models/profiles.ts';

test('split GGUFs download every shard', () => {
  assert.deepEqual(shardFiles('Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'), ['Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf']);
  assert.deepEqual(shardFiles('Qwen3.6-35B-A3B-Q4_K_M.gguf'), ['Qwen3.6-35B-A3B-Q4_K_M.gguf']);
});

test('Qwen4 wherever a Q3 or better fits; the 9B only when none does', (t) => {
  // The Mac's unified-memory rule; on a PC adjustForMachine sizes the list instead (windows.test.ts).
  const platform = process.env.WAYWARD_PLATFORM;
  process.env.WAYWARD_PLATFORM = 'darwin';
  t.after(() => {
    if (platform === undefined) delete process.env.WAYWARD_PLATFORM;
    else process.env.WAYWARD_PLATFORM = platform;
  });
  const GiB = 2 ** 30;
  const pick = (tier: TierId, gb: number) => {
    const m = new ModelManager({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-pick-')), resourcesDir: null, profile: loadProfile(tier), memBytes: gb * GiB, settings: () => ({}) as never, emit: () => {}, log: () => {} });
    return m.status()[0].name;
  };
  assert.equal(pick('compact', 16), 'Qwen3.5-9B Q4_K_M');
  assert.equal(pick('compact', 18), 'Qwen3.5-9B Q4_K_M');
  // Headroom for macOS and the user's apps (Henri, 2026-12-18): Qwen4 IQ3_XXS measured
  // 18.7–19.3 GB of a 19.3 GB budget on 24 GB, so 24 GB keeps the 9B and 32 GB steps down to IQ4_XS.
  assert.equal(pick('compact', 24), 'Qwen3.5-9B Q4_K_M');
  assert.equal(pick('standard', 32), 'Qwen4-35B-A3B UD-IQ4_XS');
  assert.equal(pick('standard', 36), 'Qwen4-35B-A3B UD-Q4_K_XL');
  assert.equal(pick('standard', 48), 'Qwen4-35B-A3B UD-Q4_K_XL');
  assert.equal(pick('pro', 64), 'Qwen4-35B-A3B UD-Q4_K_XL');
  assert.equal(pick('max', 96), 'Qwen4-35B-A3B UD-Q6_K_XL');
  assert.equal(pick('max', 128), 'Qwen4-35B-A3B UD-Q6_K_XL');
  for (const tier of TIERS) {
    const p = loadProfile(tier);
    for (const c of p.pilot.candidates) {
      assert.doesNotMatch(c.quant, /Q[12]_|IQ[12]_/, `${tier}: nothing below Q3 (${c.quant})`);
      assert.ok(c.name.startsWith('Qwen4') || c.name === 'Qwen3.5-9B', `${tier}: no Qwen3.6 or 3.8 (${c.name})`);
    }
  }
  const q4 = loadProfile('pro').pilot.candidates[0];
  assert.equal(fitsMachine(q4, 64 * GiB, 65536), true);
});

test('load failures name the line of this run that says why', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-log-'));
  const log = path.join(dir, 'llama.log');
  fs.writeFileSync(log, 'old run: error from yesterday\n');
  const start = fs.statSync(log).size;
  fs.appendFileSync(log, "llama_model_loader: loaded meta data\nllama_model_load: error loading model: unknown model architecture: 'qwen4'\nmain: exiting due to model loading error\n");
  assert.equal(loadFailureReason(log, start), 'main: exiting due to model loading error');
  fs.writeFileSync(log, 'only info\n');
  assert.equal(loadFailureReason(log), 'only info');
  assert.equal(loadFailureReason(path.join(dir, 'missing.log')), null);
});

/** A Mac with a fake llama-server that always quits while loading (a POSIX shell script). */
function setup(tweak: (p: Profile) => Profile = (p) => p, memBytes = 64 * 2 ** 30) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-models-'));
  const dataDir = path.join(root, 'data');
  const resourcesDir = path.join(root, 'resources');
  fs.mkdirSync(path.join(resourcesDir, 'llama'), { recursive: true });
  fs.cpSync(defaultProfilesDir(), path.join(resourcesDir, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, 'llama', 'llama-server'), '#!/bin/sh\necho "llama_model_load: error loading model: tensor data is not within file bounds"\nexit 1\n', { mode: 0o755 });
  const profile = tweak(loadProfile('pro'));
  const manager = new ModelManager({ dataDir, resourcesDir, profile, memBytes, settings: () => ({}) as never, emit: () => {}, log: () => {} });
  const put = (repo: string, file: string, bytes: Buffer) => {
    const dir = path.join(dataDir, 'models', repo.replace('/', '--'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), bytes);
  };
  return { manager, profile, put };
}

/** Serves `files` (by basename) like the Hugging Face resolve endpoint. */
function fakeHub(files: Record<string, Buffer>): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const body = files[path.basename(new URL(String(input)).pathname)];
    if (!body) return new Response(null, { status: 404 });
    const sha = crypto.createHash('sha256').update(body).digest('hex');
    if (init?.method === 'HEAD') return new Response(null, { status: 302, headers: { location: 'https://cdn.example/x', 'x-linked-size': String(body.length), 'x-linked-etag': `"${sha}"` } });
    return new Response(new Uint8Array(body), { status: 200, headers: { 'content-length': String(body.length) } });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

/** The fake llama-server is a shell script, which Windows can't run as llama-server.exe. */
const needsShellFake = { skip: process.platform === 'win32' ? 'the fake llama-server is a POSIX shell script; macOS CI runs these' : false };

const gguf = (size: number, fill = 1) => Buffer.concat([Buffer.from('GGUF'), Buffer.alloc(size - 4, fill)]);

test('a smaller model on disk is not used when Qwen4 fits', () => {
  const { manager, profile, put } = setup();
  const nine = profile.pilot.candidates.find((c) => c.name === 'Qwen3.5-9B')!;
  put(nine.repo, nine.file, gguf(2 * 2 ** 20));
  manager.relocate();
  assert.equal(manager.model, null);
  assert.equal(manager.status()[0].name, 'Qwen4-35B-A3B UD-Q4_K_XL');
});

test('weights on disk that fit this Mac are used', () => {
  const { manager, profile, put } = setup();
  // A lower Qwen4 quant already on disk (say from LM Studio) is reused.
  const qwen4 = profile.pilot.candidates.find((c) => c.quant === 'UD-Q3_K_XL')!;
  for (const f of shardFiles(qwen4.file)) put(qwen4.repo, f, gguf(2 * 2 ** 20));
  manager.relocate();
  assert.equal(manager.model?.spec.file, qwen4.file);
});

test('a damaged model file is downloaded again, not swapped for another model', needsShellFake, async () => {
  const small = (p: Profile): Profile => ({ ...p, pilot: { ...p.pilot, candidates: p.pilot.candidates.map((c) => ({ ...c, approxBytes: 2 ** 20 })) } });
  const { manager, profile, put } = setup(small, 16 * 2 ** 30);
  const spec = profile.pilot.candidates.find((c) => c.name === 'Qwen3.5-9B')!;
  const good = gguf(2 * 2 ** 20);
  const vision = gguf(2 * 2 ** 20, 2);
  // A cut-off copy: right header, wrong size.
  put(spec.repo, spec.file, good.subarray(0, 1.5 * 2 ** 20));
  put(spec.mmproj!.repo, spec.mmproj!.file, vision);
  const restore = fakeHub({ [spec.file]: good, [spec.mmproj!.file]: vision });
  try {
    manager.relocate();
    assert.equal(manager.model?.spec.file, spec.file);
    await assert.rejects(manager.prewarm('system'), (e: Error) => e.message.startsWith(`${spec.file} is damaged (`));
    assert.match(manager.status()[0].detail ?? '', /Try Again downloads it again/);
    await manager.prepare();
    assert.equal(manager.model?.spec.file, spec.file, 'same model');
    assert.deepEqual(fs.readFileSync(manager.model!.model), good, 'same file, downloaded again intact');
  } finally {
    restore();
    manager.shutdown();
  }
});

test('an intact model llama.cpp cannot load is reported, not re-downloaded or swapped', needsShellFake, async () => {
  const { manager, profile, put } = setup(undefined, 16 * 2 ** 30);
  const spec = profile.pilot.candidates.find((c) => c.name === 'Qwen3.5-9B')!;
  const good = gguf(2 * 2 ** 20);
  put(spec.repo, spec.file, good);
  const restore = fakeHub({ [spec.file]: good });
  try {
    manager.relocate();
    await assert.rejects(manager.prewarm('system'), /llama\.cpp could not load .*tensor data is not within file bounds/);
    assert.equal(manager.model?.spec.file, spec.file);
    await manager.prepare();
    assert.deepEqual(fs.readFileSync(manager.model!.model), good, 'left alone');
  } finally {
    restore();
    manager.shutdown();
  }
});

test('a llama-server left behind by a dead core is stopped; one whose owner still runs is not', { skip: process.platform === 'win32' }, async () => {
  const { reapStaleServers } = await import('../src/models/llama.ts');
  const { spawn, spawnSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-reap-'));
  // A stand-in named llama-server that just waits. No `exec`: once the shell
  // replaced itself with sleep, ps showed "sleep 60" and the reaper rightly left it.
  const bin = path.join(dir, 'llama-server');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
  const pids = path.join(dir, 'pids');
  fs.mkdirSync(pids);
  const deadOwner = spawnSync('true').pid!;
  const exited = (c: ReturnType<typeof spawn>) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once('exit', () => r())));

  const orphan = spawn(bin, [], { stdio: 'ignore' });
  const kept = spawn(bin, [], { stdio: 'ignore' });
  const liveOwner = spawn('sleep', ['60'], { stdio: 'ignore' });
  const reused = spawn('sleep', ['60'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(pids, `${deadOwner}.pid`), String(orphan.pid));
  // The app's server while the CLI runs beside it: its owner is alive.
  fs.writeFileSync(path.join(pids, `${liveOwner.pid}.pid`), String(kept.pid));
  // A recorded pid now used by something that is not llama-server.
  fs.writeFileSync(path.join(pids, '999999.pid'), String(reused.pid));

  assert.deepEqual(reapStaleServers(pids), [orphan.pid]);
  await exited(orphan);
  assert.equal(kept.exitCode, null);
  assert.equal(reused.exitCode, null);
  assert.deepEqual(fs.readdirSync(pids), [`${liveOwner.pid}.pid`]);
  for (const c of [kept, liveOwner, reused]) c.kill();
});
