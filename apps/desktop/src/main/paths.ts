// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Where things live, packaged and in development.
 *
 * Packaged (asar off):
 *   Wayward.app/Contents/Resources/app/dist/{main.js,core.js,voice-child.js,renderer/…}
 *   Wayward.app/Contents/Resources/{llama,voice,profiles}
 *   Wayward.app/Contents/MacOS/wayward-bridge
 *
 * Packaged on Windows (scripts/build-app-windows.mjs, asar off):
 *   <install>\resources\app\dist\…
 *   <install>\resources\{driver\wayward-driver.exe,llama\llama-server.exe,voice,profiles}
 *
 * Development: apps/desktop/dist/…, with dist/resources/ symlinked to the repo
 * by scripts/build-desktop.mjs so core sees the same layout.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { app } from 'electron';

export const DIST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const RENDERER_DIR = path.join(DIST_DIR, 'renderer');
export const ASSETS_DIR = path.join(DIST_DIR, 'assets');
export const PRELOAD_PATH = path.join(DIST_DIR, 'preload.cjs');
export const CORE_ENTRY = path.join(DIST_DIR, 'core.js');
export const VOICE_CHILD = path.join(DIST_DIR, 'voice-child.js');

/** Repo root in development (apps/desktop/dist → ../../..). */
export const REPO_ROOT = path.resolve(DIST_DIR, '..', '..', '..');

export function isPackaged(): boolean {
  return app.isPackaged;
}

export function resourcesDir(): string {
  if (app.isPackaged) return process.resourcesPath;
  return path.join(DIST_DIR, 'resources');
}

/** wayward-bridge is macOS-only (on Windows core spawns wayward-driver.exe itself): null elsewhere. */
export function bridgePath(): string | null {
  if (process.platform !== 'darwin') return null;
  const candidate = app.isPackaged
    ? path.join(path.dirname(process.execPath), 'wayward-bridge')
    : path.join(REPO_ROOT, 'native', 'driver-macos', 'build', 'wayward-bridge');
  return fs.existsSync(candidate) ? candidate : null;
}

export function rendererPage(name: string): string {
  return path.join(RENDERER_DIR, `${name}.html`);
}

export function asset(name: string): string {
  return path.join(ASSETS_DIR, name);
}
