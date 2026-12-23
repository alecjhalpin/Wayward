#!/usr/bin/env node
// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Builds Wayward.app's bundles into apps/desktop/dist/:
 *
 *   main.js          Electron main (ESM)
 *   preload.cjs      the one preload (CJS: sandboxed preloads can't be ESM)
 *   renderer/*.{html,js,css}, renderer/pcm-worklet.js
 *   assets/          tray icons
 *   core.js          packages/core/src/service.ts (utility process), if present
 *   voice-child.js   packages/voice/src/engine/child.ts, if present
 *   resources/       dev only: symlinks mirroring Contents/Resources (profiles, voice, llama)
 *
 * Usage: node scripts/build-desktop.mjs [--production] [--watch]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'apps', 'desktop');
const SRC = path.join(APP, 'src');
const DIST = path.join(APP, 'dist');
const PAGES = ['hud', 'overlay', 'confirm', 'onboarding', 'settings', 'mic', 'sandbox'];

// Lets bundled ESM call require() for Node builtins inside CJS dependencies.
const NODE_ESM_BANNER = [
  "import { createRequire as __waywardCreateRequire } from 'node:module';",
  "import { fileURLToPath as __waywardFileURLToPath } from 'node:url';",
  "import { dirname as __waywardDirname } from 'node:path';",
  'const require = __waywardCreateRequire(import.meta.url);',
  'const __filename = __waywardFileURLToPath(import.meta.url);',
  'const __dirname = __waywardDirname(__filename);',
].join('\n');

function warn(message) {
  process.stderr.write(`\x1b[33mwarn\x1b[0m ${message}\n`);
}

function info(message) {
  process.stdout.write(`${message}\n`);
}

export async function buildDesktop({ production = false, watch = false } = {}) {
  const started = Date.now();
  fs.mkdirSync(path.join(DIST, 'renderer'), { recursive: true });
  const common = {
    bundle: true,
    sourcemap: production ? false : 'linked',
    minify: production,
    logLevel: 'warning',
    legalComments: 'none',
    define: { 'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development') },
  };

  /** @type {import('esbuild').BuildOptions[]} */
  const builds = [
    {
      ...common,
      entryPoints: [path.join(SRC, 'main', 'main.ts')],
      outfile: path.join(DIST, 'main.js'),
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['electron'],
      banner: { js: NODE_ESM_BANNER },
    },
    {
      ...common,
      entryPoints: [path.join(SRC, 'preload', 'preload.ts')],
      outfile: path.join(DIST, 'preload.cjs'),
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      external: ['electron'],
    },
    {
      ...common,
      entryPoints: Object.fromEntries(PAGES.map((p) => [p, path.join(SRC, 'renderer', p, `${p}.ts`)])),
      outdir: path.join(DIST, 'renderer'),
      platform: 'browser',
      format: 'iife',
      target: 'chrome140',
      loader: { '.svg': 'text', '.woff2': 'file' },
    },
  ];

  const optional = [
    { name: 'wayward-core', entry: path.join(ROOT, 'packages', 'core', 'src', 'service.ts'), out: path.join(DIST, 'core.js') },
    { name: 'voice child', entry: path.join(ROOT, 'packages', 'voice', 'src', 'engine', 'child.ts'), out: path.join(DIST, 'voice-child.js') },
  ];
  const missing = [];
  for (const o of optional) {
    if (!fs.existsSync(o.entry)) {
      warn(`${o.name}: ${path.relative(ROOT, o.entry)} not found, skipping`);
      missing.push(o.name);
      fs.rmSync(o.out, { force: true });
      continue;
    }
    builds.push({
      ...common,
      entryPoints: [o.entry],
      outfile: o.out,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['electron', 'sherpa-onnx-node', 'sherpa-onnx-*', '*.node'],
      banner: { js: NODE_ESM_BANNER },
    });
  }

  if (watch) {
    const contexts = await Promise.all(builds.map((b) => esbuild.context(b)));
    await Promise.all(contexts.map((c) => c.watch()));
    copyStatic();
    info('watching for changes…');
    return { missing };
  }

  const results = await Promise.allSettled(builds.map((b) => esbuild.build(b)));
  const failed = results.filter((r) => r.status === 'rejected');
  for (const [i, r] of results.entries()) {
    if (r.status === 'rejected') {
      const b = builds[i];
      const name = b.outfile ? path.basename(b.outfile) : 'renderer';
      // Optional entries (core, voice child) are written by other packages; don't fail the app build on them.
      const isOptional = optional.some((o) => o.out === b.outfile);
      if (isOptional) {
        warn(`${name} failed to bundle: ${r.reason?.message?.split('\n')[0] ?? r.reason}`);
        missing.push(name);
      } else {
        throw r.reason;
      }
    }
  }
  copyStatic();
  if (!production) linkDevResources();
  info(`bundles built in ${Date.now() - started} ms${failed.length ? ` (${failed.length} optional bundle(s) failed)` : ''}`);
  return { missing };
}

function copyStatic() {
  // dist/ is the app directory: Electron reads name and version from here in
  // dev, and build-app.mjs ships it as Contents/Resources/app/package.json.
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'));
  const manifest = { name: 'wayward', productName: 'Wayward', version: pkg.version, description: pkg.description, main: 'main.js', type: 'module', private: true };
  fs.writeFileSync(path.join(DIST, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const page of PAGES) {
    fs.copyFileSync(path.join(SRC, 'renderer', page, `${page}.html`), path.join(DIST, 'renderer', `${page}.html`));
  }
  fs.copyFileSync(path.join(SRC, 'renderer', 'mic', 'pcm-worklet.js'), path.join(DIST, 'renderer', 'pcm-worklet.js'));
  const assets = path.join(APP, 'assets');
  fs.mkdirSync(path.join(DIST, 'assets'), { recursive: true });
  if (fs.existsSync(assets)) {
    for (const name of fs.readdirSync(assets)) {
      if (name.endsWith('.png')) fs.copyFileSync(path.join(assets, name), path.join(DIST, 'assets', name));
    }
  }
}

/** dist/resources mirrors Contents/Resources so core sees one layout in dev and packaged. */
function linkDevResources() {
  const res = path.join(DIST, 'resources');
  fs.mkdirSync(res, { recursive: true });
  const server = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const llama = process.env.WAYWARD_LLAMA_DIR || [path.join(os.homedir(), '.unsloth', 'llama.cpp', 'build', 'bin'), path.join(os.homedir(), '.minnow', 'models-runtime', 'llama-cpp')].find((d) => fs.existsSync(path.join(d, server)));
  const links = {
    profiles: path.join(ROOT, 'profiles'),
    voice: path.join(ROOT, 'packages', 'voice', 'resources'),
    llama,
  };
  for (const [name, target] of Object.entries(links)) {
    const link = path.join(res, name);
    fs.rmSync(link, { force: true, recursive: false });
    // Windows: directory junctions need no admin rights or Developer Mode, unlike symlinks.
    if (target && fs.existsSync(target)) fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : undefined);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  buildDesktop({ production: process.argv.includes('--production'), watch: process.argv.includes('--watch') }).catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
