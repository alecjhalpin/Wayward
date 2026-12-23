// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Model resolution and install, against a tiny local fixture archive served
 * over HTTP (never a real model download).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  DICTATION_EN,
  DICTATION_EN_06B,
  DICTATION_EN_110M,
  DICTATION_EU,
  DICTATION_MODELS,
  DICTATION_ASIA,
  DICTATION_MULTI,
  dictationModelFor,
  InstallError,
  bundledVadPath,
  hashFile,
  installDictationModel,
  waywardDictationDir,
  resolveVoiceModels,
  systemTar,
  VAD_SHA256,
} from '../src/models.ts';
import type { ArchiveSpec, DictationModel, InstallProgress } from '../src/models.ts';

const tmp = fs.mkdtempSync(path.join(process.env.WAYWARD_TEST_TMP ?? os.tmpdir(), 'wayward-voice-models-'));
const ROOT = 'fixture-model';
const FILES = [
  { name: 'encoder.int8.onnx', body: crypto.randomBytes(40_000) },
  { name: 'decoder.int8.onnx', body: Buffer.from('decoder') },
  { name: 'joiner.int8.onnx', body: Buffer.from('joiner!') },
  { name: 'tokens.txt', body: Buffer.from('▁a 0\nb 1\n') },
];
let archiveBytes: Buffer;
let server: http.Server;
let baseUrl = '';
const requests: Array<{ url: string; range?: string }> = [];

function spec(overrides: Partial<ArchiveSpec> = {}): ArchiveSpec {
  return {
    urls: [`${baseUrl}/model.tar.bz2`],
    sha256: crypto.createHash('sha256').update(archiveBytes).digest('hex'),
    bytes: archiveBytes.length,
    root: ROOT,
    files: FILES.map((f) => ({ name: f.name, bytes: f.body.length })),
    ...overrides,
  };
}

before(async () => {
  const src = path.join(tmp, 'src');
  fs.mkdirSync(path.join(src, ROOT), { recursive: true });
  for (const f of FILES) fs.writeFileSync(path.join(src, ROOT, f.name), f.body);
  fs.writeFileSync(path.join(src, ROOT, 'README.md'), 'not extracted');
  const archive = path.join(tmp, 'model.tar.bz2');
  execFileSync(systemTar(), ['-cjf', archive, '-C', src, ROOT]);
  archiveBytes = fs.readFileSync(archive);

  server = http.createServer((req, res) => {
    requests.push({ url: req.url ?? '', range: req.headers.range });
    if (req.url === '/missing') {
      res.writeHead(404).end();
      return;
    }
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    if (range) {
      const start = Number(range[1]);
      res.writeHead(206, { 'Content-Length': archiveBytes.length - start, 'Content-Range': `bytes ${start}-${archiveBytes.length - 1}/${archiveBytes.length}` });
      res.end(archiveBytes.subarray(start));
      return;
    }
    res.writeHead(200, { 'Content-Length': archiveBytes.length });
    res.end(archiveBytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const plenty = async () => 1e12;

test('install downloads, verifies, extracts only the model files and swaps into place', async () => {
  const dataDir = path.join(tmp, 'data-1');
  const phases: InstallProgress['phase'][] = [];
  const dir = await installDictationModel({ dataDir, archive: spec(), freeBytes: plenty, onProgress: (p) => phases.push(p.phase) });
  assert.equal(dir, waywardDictationDir(dataDir));
  for (const f of FILES) assert.deepEqual(fs.readFileSync(path.join(dir, f.name)), f.body);
  assert.equal(fs.existsSync(path.join(dir, 'README.md')), false, 'only listed members are extracted');
  assert.ok(fs.existsSync(path.join(dir, '.installed.json')));
  assert.equal(fs.existsSync(path.join(path.dirname(dir), '.staging')), false, 'staging is cleaned up');
  for (const phase of ['checking', 'downloading', 'verifying', 'extracting', 'installing', 'done'] as const) {
    assert.ok(phases.includes(phase), `phase ${phase}`);
  }
  // Installing again is a no-op.
  const before = requests.length;
  await installDictationModel({ dataDir, archive: spec(), freeBytes: plenty });
  assert.equal(requests.length, before, 'no second download');
});

test('a partial download resumes with an HTTP range', async () => {
  const dataDir = path.join(tmp, 'data-2');
  const staging = path.join(dataDir, 'models', 'speech', '.staging');
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, `${DICTATION_EN.id}.tar.bz2.part`), archiveBytes.subarray(0, 1000));
  requests.length = 0;
  await installDictationModel({ dataDir, archive: spec(), freeBytes: plenty });
  assert.equal(requests[0]?.range, 'bytes=1000-');
  assert.deepEqual(fs.readFileSync(path.join(waywardDictationDir(dataDir), 'tokens.txt')), FILES[3].body);
});

test('a checksum mismatch fails and installs nothing', async () => {
  const dataDir = path.join(tmp, 'data-3');
  await assert.rejects(
    installDictationModel({ dataDir, archive: spec({ sha256: '0'.repeat(64) }), freeBytes: plenty }),
    (error: unknown) => error instanceof InstallError && error.code === 'checksum_mismatch',
  );
  assert.equal(fs.existsSync(waywardDictationDir(dataDir)), false);
});

test('not enough disk space fails before downloading', async () => {
  const dataDir = path.join(tmp, 'data-4');
  requests.length = 0;
  await assert.rejects(
    installDictationModel({ dataDir, archive: spec(), freeBytes: async () => 1000 }),
    (error: unknown) => error instanceof InstallError && error.code === 'insufficient_disk_space',
  );
  assert.equal(requests.length, 0);
});

test('the real free-space check passes for a small archive', async () => {
  const dataDir = path.join(tmp, 'data-5');
  await installDictationModel({ dataDir, archive: spec() });
});

test('an aborted install stops with code aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    installDictationModel({ dataDir: path.join(tmp, 'data-6'), archive: spec(), freeBytes: plenty, signal: controller.signal }),
    (error: unknown) => error instanceof InstallError && error.code === 'aborted',
  );
});

test('a server error is a download_failed error', async () => {
  await assert.rejects(
    installDictationModel({ dataDir: path.join(tmp, 'data-7'), archive: spec({ urls: [`${baseUrl}/missing`] }), freeBytes: plenty }),
    (error: unknown) => error instanceof InstallError && error.code === 'download_failed' && /404/.test(error.message),
  );
});

test('a second URL is tried when the first fails', async () => {
  const dir = await installDictationModel({
    dataDir: path.join(tmp, 'data-8'),
    archive: spec({ urls: [`${baseUrl}/missing`, `${baseUrl}/model.tar.bz2`] }),
    freeBytes: plenty,
  });
  assert.ok(fs.existsSync(path.join(dir, 'encoder.int8.onnx')));
});

test('the default is the 0.6B; the 110M stays as the fallback', () => {
  assert.equal(DICTATION_EN, DICTATION_EN_06B);
  assert.equal(DICTATION_EN_06B.id, 'dictation-en-0.6b');
  assert.equal(DICTATION_EN_110M.id, 'dictation-en');
  assert.deepEqual(DICTATION_MODELS.map((m) => m.id), ['dictation-en-0.6b', 'dictation-en']);
  for (const model of DICTATION_MODELS) {
    assert.equal(model.license, 'CC-BY-4.0');
    assert.match(model.archive.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(model.archive.files.map((f) => f.name), ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']);
    assert.ok(model.archive.urls.every((u) => u.startsWith('https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/')));
  }
});

test('install takes a model: the 110M goes to its own folder and leaves other staging alone', async () => {
  const dataDir = path.join(tmp, 'data-9');
  const staging = path.join(dataDir, 'models', 'speech', '.staging');
  fs.mkdirSync(staging, { recursive: true });
  const other = path.join(staging, `${DICTATION_EN_06B.id}.tar.bz2.part`);
  fs.writeFileSync(other, 'half a download');
  const dir = await installDictationModel({ dataDir, model: DICTATION_EN_110M, archive: spec(), freeBytes: plenty });
  assert.equal(dir, path.join(dataDir, 'models', 'speech', 'dictation-en'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.installed.json'), 'utf8')).id, 'dictation-en');
  assert.equal(fs.readFileSync(other, 'utf8'), 'half a download', "another model's partial download survives");
});

/** Sparse files at the pinned sizes, so resolve's size check passes without the real data. */
function fakeInstall(dir: string, model: DictationModel = DICTATION_EN) {
  fs.mkdirSync(dir, { recursive: true });
  for (const file of model.archive.files) {
    const p = path.join(dir, file.name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '');
    fs.truncateSync(p, file.bytes);
  }
}

test('resolve prefers the 0.6B, then the Wayward 110M, then Minnow, else reports what is missing', () => {
  const vadPath = path.join(tmp, 'vad.onnx');
  fs.writeFileSync(vadPath, 'vad');
  const dataDir = path.join(tmp, 'resolve-data');
  const minnowDir = path.join(tmp, 'minnow', 'dictation-en');
  const upgrade = { model: 'dictation-en-0.6b', installDir: waywardDictationDir(dataDir), downloadBytes: DICTATION_EN_06B.archive.bytes };

  const none = resolveVoiceModels({ dataDir, minnowDir, vadPath });
  assert.equal(none.status, 'missing');
  assert.ok(none.status === 'missing' && none.missing.includes('dictation') && none.downloadBytes === DICTATION_EN.archive.bytes);
  assert.ok(none.status === 'missing' && none.installDir === path.join(dataDir, 'models', 'speech', 'dictation-en-0.6b'));
  assert.ok(none.status === 'missing' && none.searched.length === 3);

  fakeInstall(minnowDir, DICTATION_EN_110M);
  const minnow = resolveVoiceModels({ dataDir, minnowDir, vadPath });
  assert.deepEqual(minnow, { status: 'ready', source: 'minnow', model: 'dictation-en', models: { dictationDir: minnowDir, vadPath }, upgrade });

  const small = waywardDictationDir(dataDir, DICTATION_EN_110M);
  fakeInstall(small, DICTATION_EN_110M);
  const waywardSmall = resolveVoiceModels({ dataDir, minnowDir, vadPath });
  assert.deepEqual(waywardSmall, { status: 'ready', source: 'wayward', model: 'dictation-en', models: { dictationDir: small, vadPath }, upgrade });

  fakeInstall(waywardDictationDir(dataDir));
  const wayward = resolveVoiceModels({ dataDir, minnowDir, vadPath });
  assert.deepEqual(wayward, { status: 'ready', source: 'wayward', model: 'dictation-en-0.6b', models: { dictationDir: waywardDictationDir(dataDir), vadPath } });

  // 110M files in the 0.6B's folder do not count as the 0.6B.
  const mixed = path.join(tmp, 'resolve-mixed');
  fakeInstall(waywardDictationDir(mixed), DICTATION_EN_110M);
  assert.equal(resolveVoiceModels({ dataDir: mixed, minnowDir: null, vadPath }).status, 'missing');

  const noVad = resolveVoiceModels({ dataDir, minnowDir, vadPath: path.join(tmp, 'nope.onnx') });
  assert.ok(noVad.status === 'missing' && noVad.missing.join() === 'vad' && noVad.downloadBytes === 0);
});

test('each language family has its model; another language runs on English until its model is in', () => {
  assert.equal(dictationModelFor('en'), DICTATION_EN_06B);
  assert.equal(dictationModelFor('eu'), DICTATION_EU);
  assert.equal(dictationModelFor('asia'), DICTATION_ASIA);
  assert.equal(dictationModelFor('multi'), DICTATION_MULTI);
  const vadPath = path.join(tmp, 'vad-lang.onnx');
  fs.writeFileSync(vadPath, 'vad');
  const dataDir = path.join(tmp, 'resolve-lang');
  const none = resolveVoiceModels({ dataDir, minnowDir: null, vadPath, model: DICTATION_MULTI });
  assert.ok(none.status === 'missing' && none.downloadBytes === DICTATION_MULTI.archive.bytes && none.installDir.endsWith('dictation-multi'));
  fakeInstall(waywardDictationDir(dataDir));
  const fallback = resolveVoiceModels({ dataDir, minnowDir: null, vadPath, model: DICTATION_MULTI });
  assert.ok(fallback.status === 'ready' && fallback.model === 'dictation-en-0.6b' && fallback.upgrade?.model === 'dictation-multi');
  assert.equal(fallback.status === 'ready' && fallback.models.dictationKind, undefined);
  fakeInstall(waywardDictationDir(dataDir, DICTATION_MULTI), DICTATION_MULTI);
  const multi = resolveVoiceModels({ dataDir, minnowDir: null, vadPath, model: DICTATION_MULTI });
  assert.ok(multi.status === 'ready' && multi.model === 'dictation-multi' && !multi.upgrade && multi.models.dictationKind === 'qwen3');
  fakeInstall(waywardDictationDir(dataDir, DICTATION_EU), DICTATION_EU);
  const eu = resolveVoiceModels({ dataDir, minnowDir: null, vadPath, model: DICTATION_EU });
  assert.ok(eu.status === 'ready' && eu.model === 'dictation-eu' && eu.models.dictationKind === undefined);
  fakeInstall(waywardDictationDir(dataDir, DICTATION_ASIA), DICTATION_ASIA);
  const asia = resolveVoiceModels({ dataDir, minnowDir: null, vadPath, model: DICTATION_ASIA });
  assert.ok(asia.status === 'ready' && asia.model === 'dictation-asia' && asia.models.dictationKind === 'dolphin');
});

test('a truncated model file does not count as installed', () => {
  const dataDir = path.join(tmp, 'resolve-truncated');
  const dir = waywardDictationDir(dataDir);
  fakeInstall(dir);
  fs.truncateSync(path.join(dir, 'encoder.int8.onnx'), 10);
  const result = resolveVoiceModels({ dataDir, minnowDir: null, vadPath: bundledVadPath() });
  assert.equal(result.status, 'missing');
});

test('the bundled VAD is the pinned Silero file, and WAYWARD_VAD_PATH overrides it', async () => {
  const vad = bundledVadPath();
  assert.ok(vad.endsWith(path.join('packages', 'voice', 'resources', 'silero_vad.onnx')));
  assert.equal(await hashFile(vad), VAD_SHA256);
  process.env.WAYWARD_VAD_PATH = '/opt/wayward/silero_vad.onnx';
  try {
    assert.equal(bundledVadPath(), '/opt/wayward/silero_vad.onnx');
  } finally {
    delete process.env.WAYWARD_VAD_PATH;
  }
});
