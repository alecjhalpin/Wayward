// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Tier detection and per-tier profiles (PLAN §3.2, §3.3).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SystemInfo, TierId } from '@wayward/protocol';
import { currentOS, type OS } from '../platform.ts';

export interface ModelSpec {
  name: string;
  /** GGUF filename (first shard for split models: the other shards download beside it). */
  file: string;
  /** Folder of `file` in the repo, when the repo keeps each quant in its own folder. */
  dir?: string;
  repo: string;
  mmproj?: { file: string; repo: string; alternates?: string[]; optional?: boolean };
  license: string;
  licenseNote?: string;
  quant: string;
  /** Download size (every shard). */
  approxBytes: number;
  /**
   * What the GPU keeps resident, when less than the download: Qwen4's
   * per-layer token tables (the second shard) stay memory-mapped on the CPU side.
   */
  residentBytes?: number;
  family: string;
}

export interface Profile {
  id: TierId;
  label: string;
  memGB: [number, number];
  budgetGB: number;
  pilot: {
    candidates: ModelSpec[];
    ctx: number;
    kvType: string;
    maxImageTokens: number;
    residency: 'pinned' | 'warm' | 'on-demand';
    idleUnloadMin: number | null;
  };
  grounder: 'pilot' | ModelSpec;
  thinker: 'pilot-thinking' | ModelSpec;
  observationTokens: number;
  diffTokens: number;
  speed: 'deliberate' | 'balanced' | 'fast';
  targets: { axStepSec: number; visionStepSec: number; coldFirstActionSec: number; evalPassRate: number };
}

/**
 * What llama-server needs besides the weights at context `ctx`: the vision projector
 * and compute buffers (≈ 1.3 GB) plus a KV cache that grows with the context. Measured
 * with Qwen4 on an M5 Max (q8_0 KV, after a 6k-token prompt): 1.5 GB at 16k, 1.75 at
 * 32k, 2.2 at 64k.
 */
export function modelOverheadBytes(ctx: number): number {
  return 1.3e9 + ctx * 15_000;
}

/** Wayward's own share of memory beside the model: the speech model (≈ 1.4 GB) and Electron (≈ 0.6 GB). */
export const APP_RESERVE_BYTES = 2e9;

/**
 * Whether a pilot candidate runs on a Mac with `memBytes` of RAM at context `ctx`:
 * resident weights, llama-server's overhead and Wayward's own speech model and app
 * within the ≈ 75% of RAM macOS lets the GPU wire by default. The other 25% (6 GB on
 * 24 GB, 16 GB on 64 GB) is left to macOS and the user's apps, so nothing swaps.
 */
export function fitsMachine(spec: ModelSpec, memBytes: number, ctx: number): boolean {
  return (spec.residentBytes ?? spec.approxBytes) + modelOverheadBytes(ctx) + APP_RESERVE_BYTES <= 0.75 * memBytes;
}

export const TIERS: TierId[] = ['compact', 'standard', 'pro', 'max'];

export function defaultProfilesDir(): string {
  const env = process.env.WAYWARD_PROFILES_DIR;
  if (env) return env;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../profiles');
}

export function loadProfile(tier: TierId, dir = defaultProfilesDir()): Profile {
  const file = path.join(dir, `${tier}.json`);
  const profile = JSON.parse(fs.readFileSync(file, 'utf8')) as Profile;
  if (profile.id !== tier) throw new Error(`${file} declares id ${profile.id}`);
  return profile;
}

export function loadLicenseAllowlist(dir = defaultProfilesDir()): string[] {
  return (JSON.parse(fs.readFileSync(path.join(dir, 'license-allowlist.json'), 'utf8')) as { allowed: string[] }).allowed;
}

export type TierDecision =
  | { tier: TierId; reason: string }
  | { tier: null; reason: string };

/**
 * RAM → tier per PLAN §3.2. 16 and 18 GB Macs run Compact (a 9B Q4 fits);
 * below 16 GB needs a LAN endpoint.
 * 48 GB is Standard+ (Standard with more context); it maps to Standard here and
 * the context bump is applied by `adjustForMachine`.
 */
export function detectTier(info: Pick<SystemInfo, 'memBytes' | 'chip' | 'gpus'>, os: OS = currentOS()): TierDecision {
  if (os === 'win32') return detectWindowsTier(info);
  const gb = Math.round(info.memBytes / 2 ** 30);
  if (gb < 16) return { tier: null, reason: `${gb} GB is below the 16 GB Compact floor; use a LAN endpoint` };
  if (gb < 32) return { tier: 'compact', reason: `${gb} GB → Compact` };
  if (gb < 64) return { tier: 'standard', reason: `${gb} GB → Standard${gb >= 48 ? '+' : ''}` };
  if (gb < 96) return { tier: 'pro', reason: `${gb} GB → Pro` };
  return { tier: 'max', reason: `${gb} GB → Max` };
}

const GB = 1e9;

/**
 * Qwen4-35B-A3B quants, best first, with the size of the first shard: what llama.cpp
 * keeps in memory (the second shard holds the multi-token-prediction layer, which it
 * does not use, but it must be on disk).
 */
const QWEN4_QUANTS: [quant: string, residentGB: number][] = [
  ['UD-Q4_K_XL', 24.72],
  ['UD-Q4_K_S', 22.66],
  ['UD-IQ4_XS', 20.52],
  ['UD-Q3_K_XL', 19.36],
  ['UD-IQ3_XXS', 17.21],
  // Nothing below Q3: a 2-bit Qwen4 acts worse than the 9B, which the tier keeps instead.
];
const QWEN4_SECOND_SHARD_GB = 11.52;
/** KV cache, compute buffers and the vision projector. */
const OVERHEAD_GB = 2.5;

export function qwen4Spec(quant: string, residentGB: number): ModelSpec {
  return {
    name: 'Qwen4-35B-A3B',
    file: `Qwen4-35B-A3B-${quant}-00001-of-00002.gguf`,
    repo: 'unsloth/Qwen4-35B-A3B-GGUF',
    dir: quant,
    mmproj: { file: 'mmproj-F16.gguf', repo: 'unsloth/Qwen4-35B-A3B-GGUF', alternates: ['mmproj-Qwen4-35B-A3B-BF16.gguf'], optional: true },
    license: 'apache-2.0',
    quant,
    approxBytes: Math.round((residentGB + QWEN4_SECOND_SHARD_GB) * GB),
    family: 'qwen',
  };
}

/**
 * What a Windows PC can give the model: graphics memory less 1.5 GB for the desktop,
 * plus the share of RAM that llama.cpp may fill with expert layers (it keeps the
 * shared weights and as many experts as fit on the GPU, the rest in RAM: `--fit`).
 * RAM keeps 40% for Windows and other apps, and 3 GB for speech and the app.
 */
export function pcModelBudgetGB(info: Pick<SystemInfo, 'memBytes' | 'gpus'>): { vramGB: number; ramGB: number; totalGB: number } {
  const gpu = [...(info.gpus ?? [])].sort((a, b) => b.vramBytes - a.vramBytes)[0];
  const vramGB = Math.max(0, (gpu?.vramBytes ?? 0) / GB - 1.5);
  const ramGB = Math.max(0, (info.memBytes / GB) * 0.6 - 3);
  return { vramGB, ramGB, totalGB: vramGB + ramGB };
}

/**
 * The best Qwen4 this PC runs, or null. Needs a GPU with 6 GB or more (the shared
 * weights, KV cache and compute stay there). The best quant that fits wholly in
 * graphics memory wins: expert layers left in RAM cut decoding to a fraction (a 24 GB
 * RTX 4090 ran UD-Q4_K_XL split at ~25 tok/s, against well over 100 on the GPU alone).
 * Only when no quant fits the GPU does Qwen4 run split across GPU and RAM, and then in
 * the smallest quant (still Q3 or better), so the least spills to RAM; that needs 24 GB
 * of RAM or more, since Windows and its apps need the rest.
 */
export function qwen4ForPC(info: Pick<SystemInfo, 'memBytes' | 'gpus'>): ModelSpec | null {
  const gpu = [...(info.gpus ?? [])].sort((a, b) => b.vramBytes - a.vramBytes)[0];
  if (!gpu || gpu.vramBytes / GB < 6) return null;
  const { vramGB, totalGB } = pcModelBudgetGB(info);
  const onGPU = QWEN4_QUANTS.find(([, gb]) => gb + OVERHEAD_GB <= vramGB);
  if (onGPU) return qwen4Spec(onGPU[0], onGPU[1]);
  // A 16 GB PC can't spare RAM for experts beside Windows and its apps: it keeps the 9B.
  if (info.memBytes / GB < 23) return null;
  const smallest = QWEN4_QUANTS.at(-1)!;
  return smallest[1] + OVERHEAD_GB <= totalGB ? qwen4Spec(smallest[0], smallest[1]) : null;
}

/**
 * Windows: the model has to fit in the GPU's memory, so the tier follows VRAM first,
 * then RAM (docs/research/windows-port.md §3.3). Wayward budgets VRAM − 1.5 GB for the
 * desktop and the HUD. Unified-memory PCs (graphics memory set aside from a large RAM)
 * follow the macOS tiers on that memory. No usable GPU → no tier (use a LAN endpoint,
 * or pick a profile in Settings).
 */
function detectWindowsTier(info: Pick<SystemInfo, 'memBytes' | 'gpus'>): TierDecision {
  const ram = Math.round(info.memBytes / 2 ** 30);
  const gpu = [...(info.gpus ?? [])].sort((a, b) => b.vramBytes - a.vramBytes)[0];
  const vram = gpu ? Math.round(gpu.vramBytes / 2 ** 30) : 0;
  const name = gpu?.name ?? 'no GPU';
  // NVIDIA (0x10de) makes no unified-memory PC GPUs; 40 GB+ set aside from RAM marks one (Strix Halo).
  if (gpu && gpu.vendorId !== 0x10de && vram >= 40 && ram >= 64 && vram >= ram * 0.4) {
    // Large graphics memory carved from RAM (Ryzen AI Max): the macOS tiers apply to it.
    if (vram >= 96) return { tier: 'max', reason: `${name}, ${vram} GB graphics memory → Max` };
    if (vram >= 48) return { tier: 'pro', reason: `${name}, ${vram} GB graphics memory → Pro` };
    return { tier: 'standard', reason: `${name}, ${vram} GB graphics memory → Standard` };
  }
  if (vram >= 32 && ram >= 64) return { tier: 'max', reason: `${name} ${vram} GB, ${ram} GB RAM → Max` };
  // Qwen4 with its experts split between the GPU and RAM, wherever it fits.
  const q4 = qwen4ForPC(info);
  if (q4) {
    const tier: TierId = vram >= 16 && ram >= 32 ? 'pro' : 'standard';
    return { tier, reason: `${name} ${vram} GB, ${ram} GB RAM → ${tier === 'pro' ? 'Pro' : 'Standard'} (Qwen4 ${q4.quant})` };
  }
  if (vram >= 20 && ram >= 32) return { tier: 'pro', reason: `${name} ${vram} GB, ${ram} GB RAM → Pro` };
  if (vram >= 12 && ram >= 32) return { tier: 'standard', reason: `${name} ${vram} GB, ${ram} GB RAM → Standard` };
  if (vram >= 8 && ram >= 16) return { tier: 'compact', reason: `${name} ${vram} GB, ${ram} GB RAM → Compact` };
  return { tier: null, reason: `${name}${vram ? ` ${vram} GB` : ''}, ${ram} GB RAM: below the 8 GB graphics / 16 GB RAM floor; use a LAN endpoint` };
}

/**
 * Machine-specific tweaks on top of the profile: Standard+ at 48 GB on a Mac. On a
 * Windows PC the profile's Qwen4 quants (sized for a Mac's unified memory) give way to
 * the Qwen4 from qwen4ForPC (graphics memory alone first, then graphics memory plus RAM); models that don't fit
 * are dropped, and the 9B stays last on every tier.
 */
export function adjustForMachine(profile: Profile, info: Pick<SystemInfo, 'memBytes' | 'gpus'>, os: OS = currentOS()): Profile {
  if (os === 'win32') {
    const { totalGB } = pcModelBudgetGB(info);
    const q4 = qwen4ForPC(info);
    const fits = (c: ModelSpec) => c.name === 'Qwen3.5-9B' || (c.name !== 'Qwen4-35B-A3B' && c.approxBytes / GB + OVERHEAD_GB <= totalGB);
    const candidates = [...(q4 ? [q4] : []), ...profile.pilot.candidates.filter(fits)];
    return { ...profile, pilot: { ...profile.pilot, candidates } };
  }
  const gb = Math.round(info.memBytes / 2 ** 30);
  if (profile.id === 'standard' && gb >= 48) {
    return { ...profile, label: 'Standard+', pilot: { ...profile.pilot, ctx: 65536 } };
  }
  return profile;
}
