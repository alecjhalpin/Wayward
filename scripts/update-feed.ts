// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The small YAML files Wayward's self-update needs, written by
 * scripts/build-app.mjs (macOS) and scripts/build-app-windows.mjs (Windows):
 *
 * - `app-update.yml`, inside the app (Contents/Resources; resources\ on
 *   Windows). electron-updater reads its cache folder name from it; the feed
 *   itself is set in code (apps/desktop/src/main/updater.ts).
 * - `latest-mac.yml`, next to the zip and uploaded with it to the GitHub
 *   release. electron-updater reads the version from it, downloads the zip it
 *   names and checks the download against its sha512.
 * - `latest.yml`, the same for Windows, naming the NSIS installer
 *   (Wayward-Setup-<version>-x64.exe), which the app runs silently to update.
 *
 * Kept in TypeScript (Node runs it directly) so the tests can check the
 * output with electron-updater's own parser.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const UPDATE_OWNER = 'alecjhalpin';
export const UPDATE_REPO = 'Wayward';
/** ~/Library/Caches/<this> (%LOCALAPPDATA%\<this> on Windows): where electron-updater keeps a downloaded update. */
export const UPDATER_CACHE_DIR = 'wayward-updater';

/** Single-quoted YAML scalar. */
function q(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function sha512Base64(file: string): string {
  return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');
}

export interface FeedEntry {
  version: string;
  /** The zip's file name as uploaded to the release (no folders, no spaces). */
  zipName: string;
  sha512: string;
  size: number;
  releaseDate: string;
}

export interface WindowsFeedEntry {
  version: string;
  /** The installer's file name as uploaded to the release (no folders, no spaces). */
  installerName: string;
  sha512: string;
  size: number;
  releaseDate: string;
}

function feedYml(e: { version: string; fileName: string; sha512: string; size: number; releaseDate: string }, ext: string, what: string): string {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(e.version)) throw new Error(`not a release version: ${e.version}`);
  if (e.fileName !== path.basename(e.fileName) || /\s/.test(e.fileName) || !e.fileName.endsWith(ext)) throw new Error(`bad ${what} name: ${e.fileName}`);
  if (!/^[A-Za-z0-9+/]{86}==$/.test(e.sha512)) throw new Error('sha512 must be base64 (88 characters)');
  if (!Number.isInteger(e.size) || e.size <= 0) throw new Error(`bad size: ${e.size}`);
  return [
    `version: ${q(e.version)}`,
    'files:',
    `  - url: ${q(e.fileName)}`,
    `    sha512: ${q(e.sha512)}`,
    `    size: ${e.size}`,
    `path: ${q(e.fileName)}`,
    `sha512: ${q(e.sha512)}`,
    `releaseDate: ${q(e.releaseDate)}`,
    '',
  ].join('\n');
}

export function latestMacYml(entry: FeedEntry): string {
  return feedYml({ ...entry, fileName: entry.zipName }, '.zip', 'zip');
}

export function latestWindowsYml(entry: WindowsFeedEntry): string {
  return feedYml({ ...entry, fileName: entry.installerName }, '.exe', 'installer');
}

export function appUpdateYml(): string {
  return [`owner: ${q(UPDATE_OWNER)}`, `repo: ${q(UPDATE_REPO)}`, `provider: github`, `updaterCacheDirName: ${q(UPDATER_CACHE_DIR)}`, ''].join('\n');
}

/** Writes latest-mac.yml next to the zip and returns its path. */
export function writeLatestMacYml(zipPath: string, version: string, now = new Date()): string {
  const out = path.join(path.dirname(zipPath), 'latest-mac.yml');
  const yml = latestMacYml({ version, zipName: path.basename(zipPath), sha512: sha512Base64(zipPath), size: fs.statSync(zipPath).size, releaseDate: now.toISOString() });
  fs.writeFileSync(out, yml);
  return out;
}

/** Writes latest.yml (the Windows feed) next to the installer and returns its path. */
export function writeLatestWindowsYml(installerPath: string, version: string, now = new Date()): string {
  const out = path.join(path.dirname(installerPath), 'latest.yml');
  const yml = latestWindowsYml({ version, installerName: path.basename(installerPath), sha512: sha512Base64(installerPath), size: fs.statSync(installerPath).size, releaseDate: now.toISOString() });
  fs.writeFileSync(out, yml);
  return out;
}
