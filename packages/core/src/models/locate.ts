// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Finds model artifacts already on disk before downloading anything
 * (PLAN §5.7 "reuse before load"): Wayward's own store, Minnow, LM Studio,
 * the Hugging Face cache and an admin-shared folder.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelSpec } from './profiles.ts';

/**
 * Where to look for weights: Wayward's own store, then folders other apps share.
 * WAYWARD_MODEL_ROOTS replaces the shared folders (paths joined with the OS path
 * delimiter; empty for none), as the tests do so models on the machine don't count.
 */
export function searchRoots(dataDir: string): string[] {
  const own = path.join(dataDir, 'models');
  const env = process.env.WAYWARD_MODEL_ROOTS;
  if (env !== undefined) return [own, ...env.split(path.delimiter).filter(Boolean)];
  const home = os.homedir();
  return [
    own,
    '/Users/Shared/Wayward/models',
    path.join(home, '.minnow/models/artifacts'),
    path.join(home, '.lmstudio/models'),
    path.join(home, '.cache/lm-studio/models'),
    path.join(home, '.cache/huggingface/hub'),
  ];
}

const cache = new Map<string, string>();

function walkFind(root: string, filename: string, maxDepth: number): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.name === filename && (e.isFile() || e.isSymbolicLink())) {
      const full = path.join(root, e.name);
      try {
        if (fs.statSync(full).size > 1024 * 1024) return full; // skip broken / LFS stubs
      } catch {
        // dangling symlink
      }
    }
  }
  if (maxDepth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'blobs') continue;
    const found = walkFind(path.join(root, e.name), filename, maxDepth - 1);
    if (found) return found;
  }
  return null;
}

export function findFile(filename: string, roots: string[], opts: { near?: string } = {}): string | null {
  if (opts.near) {
    const sibling = path.join(path.dirname(opts.near), filename);
    if (fs.existsSync(sibling)) return sibling;
  }
  const key = `${filename}\n${roots.join('\n')}`;
  // Only hits are cached: a miss is searched again, so a model downloaded or
  // repaired during this session is found.
  const hit = cache.get(key);
  if (hit && fs.existsSync(hit)) return hit;
  let found: string | null = null;
  for (const root of roots) {
    found = walkFind(root, filename, 6);
    if (found) break;
  }
  if (found) cache.set(key, found);
  else cache.delete(key);
  return found;
}

/** Every shard of a split GGUF ("…-00001-of-00003.gguf"), or just the file. */
export function shardFiles(file: string): string[] {
  const m = /^(.*)-00001-of-(\d{5})\.gguf$/.exec(file);
  if (!m) return [file];
  const count = Number(m[2]);
  return Array.from({ length: count }, (_, i) => `${m[1]}-${String(i + 1).padStart(5, '0')}-of-${m[2]}.gguf`);
}

export interface LocatedModel {
  spec: ModelSpec;
  model: string;
  mmproj: string | null;
}

/**
 * The first candidate whose weights are on disk. The mmproj is searched next
 * to the weights first, then by name across the roots (and its alternates),
 * preferring one from the same repo directory.
 */
export function locateModel(candidates: ModelSpec[], roots: string[]): LocatedModel | null {
  for (const spec of candidates) {
    const model = findFile(spec.file, roots);
    if (!model) continue;
    // A split model is only usable with every shard beside the first.
    if (shardFiles(spec.file).some((f) => !fs.existsSync(path.join(path.dirname(model), f)))) continue;
    let mmproj: string | null = null;
    if (spec.mmproj) {
      const names = [spec.mmproj.file, ...(spec.mmproj.alternates ?? [])];
      for (const name of names) {
        mmproj = findFile(name, roots, { near: model });
        // A generic name like mmproj-F16.gguf must come from the same repo.
        if (mmproj && name === spec.mmproj.file && !mmproj.includes(spec.repo.replace('/', '--')) && path.dirname(mmproj) !== path.dirname(model)) {
          mmproj = findRepoFile(spec.mmproj.repo, name, roots);
        }
        if (mmproj) break;
      }
    }
    return { spec, model, mmproj };
  }
  return null;
}

/** Looks for `name` under a Hugging Face cache or Wayward store directory for `repo`. */
function findRepoFile(repo: string, name: string, roots: string[]): string | null {
  const hfDir = `models--${repo.replace('/', '--')}`;
  for (const root of roots) {
    const candidates = [path.join(root, hfDir), path.join(root, repo), path.join(root, repo.replace('/', '--'))];
    for (const dir of candidates) {
      if (!fs.existsSync(dir)) continue;
      const found = walkFind(dir, name, 4);
      if (found) return found;
    }
  }
  return null;
}

export function llamaRuntimeCandidates(resourcesDir: string | null): string[] {
  const home = os.homedir();
  return [
    process.env.WAYWARD_LLAMA_DIR ?? '',
    resourcesDir ? path.join(resourcesDir, 'llama') : '',
    path.join(home, '.unsloth/llama.cpp/build/bin'),
    path.join(home, '.minnow/models-runtime/llama-cpp'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(Boolean);
}

/** Build number from `llama-server --version` ("version: 1.1.0-dev (build 12966, …)" or "version: 9628 (…)"). */
export function llamaBuildNumber(binary: string): number {
  const r = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true, env: { ...process.env, DYLD_LIBRARY_PATH: path.dirname(binary) } });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return Number(/build (\d+)/.exec(out)?.[1] ?? /version: (\d+)/.exec(out)?.[1] ?? 0);
}

/**
 * The llama-server to use. An explicit WAYWARD_LLAMA_DIR or the bundled copy
 * wins; otherwise the newest build found (new model architectures need new builds).
 */
export function findLlamaServer(resourcesDir: string | null): string | null {
  const found: { bin: string; build: number; preferred: boolean }[] = [];
  for (const [i, dir] of llamaRuntimeCandidates(resourcesDir).entries()) {
    const bin = path.join(dir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    try {
      fs.accessSync(bin, fs.constants.X_OK);
    } catch {
      continue;
    }
    const preferred = i === 0 && !!process.env.WAYWARD_LLAMA_DIR;
    const bundled = !!resourcesDir && dir === path.join(resourcesDir, 'llama');
    if (preferred || bundled) return bin;
    found.push({ bin, build: llamaBuildNumber(bin), preferred });
  }
  found.sort((a, b) => b.build - a.build);
  return found[0]?.bin ?? null;
}
