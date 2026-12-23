// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The update logic that needs no Electron and no network, so it can be
 * tested: version comparison, the status reducer, when to check, when to
 * prompt and when to install, release-note cleanup, error wording, and what
 * to do with WaywardDriver after the app changed version.
 *
 * updater.ts wires this to electron-updater; controller.ts decides when the
 * HUD may show the prompt.
 */

import type { UpdateStatus, UpdateUnsupportedReason } from '../shared/ipc.ts';
import { t } from '../shared/i18n.ts';

/** Where releases come from. The only host update checks talk to is github.com (plus its release download hosts). */
export const UPDATE_REPO = { owner: 'alecjhalpin', repo: 'Wayward' } as const;
/** The team that signs releases (WaywardDriver pins the same one). */
export const RELEASE_TEAM_ID = ''; // Unconfigured. Never trust another product’s signing team.

/** Wait after launch before the first automatic check, so it doesn't compete with core starting. */
export const FIRST_CHECK_DELAY_MS = 20_000;
/** How often the schedule looks at whether a check is due (catches up after sleep). */
export const CHECK_TICK_MS = 15 * 60 * 1000;
/** Automatic checks: every few hours. */
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** After a failed check or download, try again sooner. */
export const RETRY_INTERVAL_MS = 60 * 60 * 1000;
/** How long the "ready to install" prompt stays in the HUD. */
export const PROMPT_VISIBLE_MS = 20_000;

// ── Versions ─────────────────────────────────────────────────────────────────

interface ParsedVersion {
  core: [number, number, number];
  pre: string[];
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(text: string): ParsedVersion | null {
  const m = SEMVER.exec(text.trim());
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

export function isValidVersion(text: unknown): text is string {
  return typeof text === 'string' && parseVersion(text) !== null;
}

/** Semver order: -1, 0 or 1; null if either isn't a version. A pre-release sorts before its release. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x.core[i]! !== y.core[i]!) return x.core[i]! < y.core[i]! ? -1 : 1;
  }
  if (!x.pre.length || !y.pre.length) {
    if (x.pre.length === y.pre.length) return 0;
    return x.pre.length ? -1 : 1;
  }
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) === 1;
}

export function releasePageUrl(version: string | null): string {
  const base = `https://github.com/${UPDATE_REPO.owner}/${UPDATE_REPO.repo}/releases`;
  return version && isValidVersion(version) ? `${base}/tag/v${version.replace(/^v/, '')}` : base;
}

// ── Support ──────────────────────────────────────────────────────────────────

/**
 * Reads `codesign -dv --verbose=2` output: signed with a Developer ID from
 * the team that signs releases. Squirrel.Mac only installs an update whose
 * signature matches the running app's, so any other build (ad-hoc, or a
 * fork signed by someone else) would download updates it can never install.
 * Without --verbose=2 codesign leaves out the Authority lines.
 */
export function isReleaseSigned(codesignOutput: string, team: string = RELEASE_TEAM_ID): boolean {
  if (!/^[A-Z0-9]{10}$/.test(team)) return false;
  if (/Signature=adhoc/i.test(codesignOutput)) return false;
  return /Authority=Developer ID Application/i.test(codesignOutput) && new RegExp(`^TeamIdentifier=${team}$`, 'm').test(codesignOutput);
}

/** Running from the DMG or a copy macOS translocated: a path that goes away (or changes every launch). */
export function runningFromTemporaryCopy(execPath: string): boolean {
  return execPath.startsWith('/Volumes/') || execPath.includes('/AppTranslocation/');
}

/**
 * Windows: only a copy the NSIS installer put in place can update itself (the
 * update is the next installer, run silently over it). The installer writes
 * its uninstaller next to Wayward.exe; the portable zip has none.
 */
export const WINDOWS_UNINSTALLER = 'Uninstall Wayward.exe';

export function updateSupport(opts: { packaged: boolean; platform: string; execPath: string; codesignOutput: () => string; windowsInstalled?: () => boolean }): UpdateUnsupportedReason | null {
  if (!opts.packaged) return 'dev';
  if (opts.platform === 'win32') {
    // Releases aren't Authenticode signed yet: the download is checked against the
    // sha512 in latest.yml, which comes from the same GitHub release over HTTPS.
    return opts.windowsInstalled?.() ? null : 'not-installed';
  }
  if (opts.platform !== 'darwin') return 'platform';
  // Squirrel.Mac can't replace an app on the read-only DMG or in a translocated copy.
  if (runningFromTemporaryCopy(opts.execPath)) return 'not-installed';
  // Squirrel.Mac only accepts an update whose signature matches the running app's.
  if (!isReleaseSigned(opts.codesignOutput())) return 'unsigned';
  return null;
}

// ── Status ───────────────────────────────────────────────────────────────────

export type UpdateEvent =
  | { kind: 'check-started'; at: number }
  | { kind: 'available'; version: string; notes: string | null; at: number }
  | { kind: 'not-available'; at: number }
  | { kind: 'progress'; percent: number }
  | { kind: 'downloaded'; version: string; notes: string | null; at: number }
  | { kind: 'failed'; message: string; at: number }
  | { kind: 'automatic'; on: boolean }
  | { kind: 'scheduled'; at: number | null }
  | { kind: 'install-queued'; on: boolean };

export function initialUpdateStatus(opts: { currentVersion: string; automatic: boolean; unsupported: UpdateUnsupportedReason | null }): UpdateStatus {
  return {
    state: opts.unsupported ? 'unsupported' : 'idle',
    unsupported: opts.unsupported,
    currentVersion: opts.currentVersion,
    automatic: opts.automatic,
    version: null,
    notes: null,
    releaseUrl: null,
    percent: null,
    lastCheckedAt: null,
    nextCheckAt: null,
    error: null,
    installQueued: false,
  };
}

export function reduceUpdateStatus(status: UpdateStatus, event: UpdateEvent): UpdateStatus {
  if (event.kind === 'automatic') return status.automatic === event.on ? status : { ...status, automatic: event.on, nextCheckAt: event.on ? status.nextCheckAt : null };
  if (status.state === 'unsupported') return status;
  switch (event.kind) {
    case 'check-started':
      // A check while downloading or ready changes nothing the user sees.
      if (status.state === 'ready' || status.state === 'downloading') return status;
      return { ...status, state: 'checking', error: null };
    case 'available':
      if (status.state === 'ready') return status;
      if (!isNewerVersion(event.version, status.currentVersion)) return reduceUpdateStatus(status, { kind: 'not-available', at: event.at });
      return { ...status, state: 'downloading', version: event.version, notes: event.notes, releaseUrl: releasePageUrl(event.version), percent: 0, lastCheckedAt: event.at, error: null };
    case 'not-available':
      if (status.state === 'ready' || status.state === 'downloading') return { ...status, lastCheckedAt: event.at };
      return { ...status, state: 'idle', version: null, notes: null, releaseUrl: null, percent: null, lastCheckedAt: event.at, error: null };
    case 'progress':
      if (status.state !== 'downloading') return status;
      return { ...status, percent: Math.max(0, Math.min(100, Math.round(event.percent))) };
    case 'downloaded':
      if (!isNewerVersion(event.version, status.currentVersion)) return status;
      return { ...status, state: 'ready', version: event.version, notes: event.notes ?? status.notes, releaseUrl: releasePageUrl(event.version), percent: 100, lastCheckedAt: event.at, error: null };
    case 'failed':
      // No checks run while an update is ready, so an error then means Squirrel.Mac
      // couldn't stage or install it: it is no longer ready. The next check fetches it again.
      return { ...status, state: 'error', percent: null, lastCheckedAt: event.at, error: event.message, installQueued: false };
    case 'scheduled':
      return { ...status, nextCheckAt: event.at };
    case 'install-queued':
      if (status.state !== 'ready') return status.installQueued ? { ...status, installQueued: false } : status;
      return { ...status, installQueued: event.on };
  }
}

// ── Decisions ────────────────────────────────────────────────────────────────

/** Whether an automatic check is due: never checked, or the interval (shorter after a failure) has passed. */
export function isCheckDue(opts: { lastAttemptAt: number | null; lastFailed: boolean; now: number }): boolean {
  if (opts.lastAttemptAt === null) return true;
  return opts.now - opts.lastAttemptAt >= (opts.lastFailed ? RETRY_INTERVAL_MS : CHECK_INTERVAL_MS);
}

/** Whether to start a check now. Manual checks run even with automatic checks off: the user asked. */
export function shouldCheck(opts: { status: UpdateStatus; manual: boolean; inFlight: boolean }): boolean {
  const { status } = opts;
  if (status.state === 'unsupported' || opts.inFlight) return false;
  if (status.state === 'downloading' || status.state === 'ready') return false;
  return opts.manual || status.automatic;
}

/**
 * What to do about a ready update while nothing is asked of Wayward. Never
 * while a task runs, Wayward listens, a card or question waits, or the HUD
 * shows something else: those wait until the HUD is hidden again.
 */
export function nextUpdateStep(opts: { status: UpdateStatus; promptedVersion: string | null; busy: boolean; hudHidden: boolean }): 'install' | 'prompt' | 'wait' | 'none' {
  const { status } = opts;
  if (status.state !== 'ready' || !status.version) return 'none';
  if (!status.installQueued && opts.promptedVersion === status.version) return 'none';
  if (opts.busy || !opts.hudHidden) return 'wait';
  return status.installQueued ? 'install' : 'prompt';
}

/** The user chose Restart to Update: do it now, or once the running task is over. */
export function restartRequest(opts: { status: UpdateStatus; busy: boolean }): 'install' | 'queue' | 'none' {
  if (opts.status.state !== 'ready') return 'none';
  return opts.busy ? 'queue' : 'install';
}

// ── Release notes ────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' };

function decodeEntities(value: string): string {
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/giu, (entity, code: string) => {
    if (code.startsWith('#')) {
      const hex = code[1]?.toLowerCase() === 'x';
      const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    }
    return ENTITIES[code.toLowerCase()] ?? entity;
  });
}

/** GitHub's release feed carries notes as HTML; electron-updater may give a string or a list. Plain text out. */
export function releaseNotesToText(notes: unknown): string | null {
  const parts: string[] = [];
  if (typeof notes === 'string') parts.push(notes);
  else if (Array.isArray(notes)) {
    for (const item of notes) {
      if (item && typeof item === 'object' && typeof (item as { note?: unknown }).note === 'string') parts.push((item as { note: string }).note);
    }
  }
  const text = decodeEntities(
    parts
      .join('\n')
      .replace(/<\s*br\s*\/?\s*>/giu, '\n')
      .replace(/<\s*li(?:\s[^>]*)?>/giu, '- ')
      .replace(/<\s*\/\s*li\s*>/giu, '\n')
      .replace(/<\s*h([1-6])(?:\s[^>]*)?>/giu, (_m, level: string) => `${'#'.repeat(Number(level))} `)
      .replace(/<\s*\/\s*(?:h[1-6]|p|div|section|ul|ol)\s*>/giu, '\n')
      .replace(/<[^>]+>/gu, ' '),
  )
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  return text.length > 0 ? text : null;
}

/**
 * A line or two for the HUD: the items of the notes, without headings, the
 * "Full Changelog" link or GitHub's "by @someone in <url>" tails.
 */
export function notesExcerpt(text: string | null, max = 140): string {
  if (!text) return '';
  const items = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !/^\**full changelog\**\s*:/i.test(line) && !/^\**new contributors\**$/i.test(line) && !/made their first contribution/i.test(line))
    .map((line) =>
      line
        .replace(/^[-*•]\s+/, '')
        .replace(/\s+by @[\w-]+ in https?:\/\/\S+$/i, '')
        .replace(/\s+in https?:\/\/github\.com\/\S+$/i, '')
        .replace(/\*\*|__|`/g, '')
        .trim(),
    )
    .filter(Boolean);
  const joined = items.join(' · ');
  if (joined.length <= max) return joined;
  const cut = joined.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s·,;:]+$/, '')}…`;
}

// ── Errors ───────────────────────────────────────────────────────────────────

/** electron-updater, Squirrel.Mac and NSIS errors, in words a user can act on. */
export function friendlyUpdateError(raw: unknown, platform: string = process.platform): string {
  const windows = platform === 'win32';
  const text = String((raw as { message?: unknown })?.message ?? raw ?? '');
  const code = String((raw as { code?: unknown })?.code ?? '');
  const has = (re: RegExp) => re.test(text) || re.test(code);
  if (has(/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|ERR_CONNECTION|ERR_TIMED_OUT|ERR_PROXY/i)) {
    return t('Couldn’t reach GitHub. Check the internet connection and try again.');
  }
  if (has(/ERR_UPDATER_NO_PUBLISHED_VERSIONS|ERR_UPDATER_LATEST_VERSION_NOT_FOUND/)) return t('No Wayward release is published on GitHub yet.');
  if (has(/ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|latest(-mac)?\.yml/)) return t('The newest release has no {0} update files yet. Try again later.', windows ? 'Windows' : 'Mac');
  if (has(/ERR_UPDATER_ZIP_FILE_NOT_FOUND|ERR_UPDATER_NO_FILES_PROVIDED/)) return t('The newest release has no {0} download yet. Try again later.', windows ? 'Windows' : 'Mac');
  if (has(/sha512 checksum mismatch|checksum mismatch|ERR_CHECKSUM_MISMATCH/i)) return t('The download was damaged on the way. Wayward will try again later.');
  if (has(/code ?signature|did not pass validation|designated requirement|SQRLCodeSignatureErrorDomain/i)) return t('macOS refused the update because it isn’t signed by Wayward’s developer. It wasn’t installed.');
  if (has(/read-only|ShipIt|could not be moved|Permission denied|EACCES|EPERM/i)) {
    return windows ? t('Wayward couldn’t run the update installer. Download the newest installer from GitHub and run it.') : t('Wayward couldn’t replace itself. Move Wayward to the Applications folder and try again.');
  }
  if (has(/rate limit|\b403\b|\b429\b/i)) return t('GitHub is limiting requests right now. Wayward will try again later.');
  if (has(/\b5\d\d\b/)) return t('GitHub had a problem answering. Wayward will try again later.');
  if (has(/ENOSPC/)) return t('There isn’t enough disk space to download the update.');
  const first = text.split('\n')[0]!.replace(/^Error:\s*/, '').trim();
  return first ? t('The update failed: {0}', first.length > 160 ? `${first.slice(0, 159)}…` : first) : t('The update failed for an unknown reason. The log has details.');
}

export function unsupportedReasonText(reason: UpdateUnsupportedReason, platform: string = process.platform): string {
  switch (reason) {
    case 'dev':
      return t('Development builds don’t update themselves.');
    case 'unsigned':
      return t('This build isn’t signed with Wayward’s Developer ID, so it can’t update itself. Download a release from GitHub.');
    case 'not-installed':
      return platform === 'win32' ? t('This copy wasn’t installed with the Wayward installer, so it can’t update itself. Install Wayward with Wayward-Setup to get updates.') : t('Move Wayward to the Applications folder to get updates.');
    case 'platform':
      return t('Updates are only available on macOS and Windows.');
  }
}

// ── Privacy ──────────────────────────────────────────────────────────────────

/**
 * electron-updater sends a per-install random id (`x-user-staging-id`) with
 * every check, for staged rollouts. Wayward doesn't use those, so the header
 * is dropped: a check carries nothing beyond what an HTTP request needs.
 */
export function stripIdentifyingHeaders<T extends Record<string, unknown>>(headers: T | null | undefined): T | null {
  if (!headers) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (/^x-user-/i.test(key)) continue;
    out[key] = value;
  }
  return Object.keys(out).length ? (out as T) : null;
}

// ── WaywardDriver after an update ─────────────────────────────────────────────

/**
 * After the app changed version the old WaywardDriver may still be running
 * (launchd keeps it alive across app quits). Restart it so the binary in the
 * new bundle runs; re-register it if its launchd plist changed, because
 * launchd reads the plist at registration. Unknown history (the first run of
 * a build with this code) also restarts; the caller only acts if the agent
 * is registered.
 */
export function driverRefreshPlan(opts: { previousVersion: string | null; currentVersion: string; previousPlistHash: string | null; plistHash: string | null }): 'none' | 'restart' | 'reregister' {
  const plistChanged = !!opts.previousPlistHash && !!opts.plistHash && opts.previousPlistHash !== opts.plistHash;
  if (plistChanged) return 'reregister';
  if (opts.previousVersion === opts.currentVersion) return 'none';
  return 'restart';
}
