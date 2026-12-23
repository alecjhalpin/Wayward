// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Self-update from GitHub releases of alecjhalpin/Wayward, the way Minnow does
 * it: electron-updater reads the release feed on github.com.
 *
 * - macOS: downloads the zip named in the release's latest-mac.yml (checked
 *   against its sha512) and hands it to Squirrel.Mac, which checks that the
 *   new app carries the same code signature before it swaps the bundle.
 * - Windows: downloads the installer named in latest.yml (checked against
 *   its sha512) and, on Restart to Update or quit, runs it silently over the
 *   per-user install (no admin), which then starts the new Wayward. Releases
 *   aren't Authenticode signed yet, so there is no publisher check; only a
 *   copy the installer put in place updates (not the portable zip).
 *
 * - Automatic checks (the user can turn them off): 20 s after launch, then
 *   every 4 hours; an hour after a failure. Checking for Updates… works
 *   either way.
 * - Only published releases count: drafts are not in the feed, and
 *   pre-releases are skipped (GitHub's "latest release").
 * - The download runs in the background. When it's ready the controller
 *   shows a quiet HUD prompt once Wayward is idle; if the user ignores it,
 *   Squirrel.Mac installs it when Wayward quits.
 * - Requests go to github.com and its release download hosts only, with no
 *   cookies (electron-updater's own session) and without electron-updater's
 *   per-install staging id.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';
import electronUpdater, { type AppUpdater, type ProgressInfo, type UpdateDownloadedEvent, type UpdateInfo } from 'electron-updater';
import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider.js';
import type { ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider.js';
import type { CustomPublishOptions } from 'builder-util-runtime';
import type { OutgoingHttpHeaders } from 'node:http';

import type { UpdateStatus } from '../shared/ipc.ts';
import { scoped } from './log.ts';
import {
  CHECK_INTERVAL_MS,
  CHECK_TICK_MS,
  FIRST_CHECK_DELAY_MS,
  RETRY_INTERVAL_MS,
  UPDATE_REPO,
  friendlyUpdateError,
  initialUpdateStatus,
  isCheckDue,
  reduceUpdateStatus,
  releaseNotesToText,
  shouldCheck,
  stripIdentifyingHeaders,
  updateSupport,
  WINDOWS_UNINSTALLER,
  type UpdateEvent,
} from './updater-core.ts';
import { t } from '../shared/i18n.ts';

const log = scoped('updater');

/** Stand-in for electron-updater's random per-install id, which Wayward never creates or sends. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
/** Re-enabling automatic checks checks soon, not at once (the toggle may be flicked). */
const REENABLE_DELAY_MS = 5_000;
/** Passed to the relaunched (old) app when an install failed after Wayward had shut down for it. */
const FAILED_ARG = '--wayward-update-failed=';
/** How long Squirrel.Mac (or the Windows installer) gets to quit Wayward after Restart to Update. */
const INSTALL_TIMEOUT_MS = 3 * 60_000;

/** GitHub's provider, minus the identifying header. */
class WaywardGitHubProvider extends GitHubProvider {
  constructor(_options: CustomPublishOptions, updater: AppUpdater, runtime: ProviderRuntimeOptions) {
    super({ provider: 'github', owner: UPDATE_REPO.owner, repo: UPDATE_REPO.repo }, updater, runtime);
  }

  override setRequestHeaders(value: OutgoingHttpHeaders | null): void {
    super.setRequestHeaders(stripIdentifyingHeaders(value));
  }
}

export type ManualResult =
  | { kind: 'up-to-date'; version: string }
  | { kind: 'downloading'; version: string }
  | { kind: 'ready'; version: string }
  | { kind: 'failed'; message: string }
  | { kind: 'unsupported'; message: string };

export interface UpdaterHooks {
  onStatus(status: UpdateStatus): void;
  /** The outcome of a check the user asked for, so they hear back. */
  onManualResult(result: ManualResult): void;
  /** The last Restart to Update didn't go through (Squirrel.Mac refused or failed); said after the relaunch. */
  onInstallFailed(message: string): void;
}

export class Updater {
  private status: UpdateStatus;
  private updater: AppUpdater | null = null;
  private readonly hooks: UpdaterHooks;
  private readonly prepareQuit: () => Promise<void>;
  /** Wayward shut down for an install: a failure now means relaunching. */
  private shutDown = false;
  private firstTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private inFlight = false;
  /** A check the user asked for is under way; reported back when it ends. */
  private manual = false;
  private lastAttemptAt: number | null = null;
  private lastFailed = false;
  private installing = false;
  private started = false;

  constructor(opts: { automatic: boolean; hooks: UpdaterHooks; prepareQuit: () => Promise<void> }) {
    this.hooks = opts.hooks;
    this.prepareQuit = opts.prepareQuit;
    this.status = initialUpdateStatus({ currentVersion: app.getVersion(), automatic: opts.automatic, unsupported: null });
  }

  get current(): UpdateStatus {
    return this.status;
  }

  /** Works out whether this copy can update itself, then starts the schedule. */
  start(): void {
    if (this.started) return;
    this.started = true;
    const unsupported = updateSupport({
      packaged: app.isPackaged,
      platform: process.platform,
      execPath: process.execPath,
      codesignOutput: () => {
        const r = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', process.execPath], { encoding: 'utf8', timeout: 10_000 });
        return `${r.stdout ?? ''}${r.stderr ?? ''}`;
      },
      windowsInstalled: () => fs.existsSync(path.join(path.dirname(process.execPath), WINDOWS_UNINSTALLER)),
    });
    this.status = initialUpdateStatus({ currentVersion: app.getVersion(), automatic: this.status.automatic, unsupported });
    const failed = process.argv.find((a) => a.startsWith(FAILED_ARG));
    if (failed) {
      // The previous run shut down to install an update and Squirrel.Mac refused: say so now.
      const message = decodeURIComponent(failed.slice(FAILED_ARG.length)).slice(0, 300);
      this.lastFailed = true;
      this.lastAttemptAt = Date.now();
      this.dispatch({ kind: 'failed', message, at: Date.now() });
      setTimeout(() => this.hooks.onInstallFailed(message), 3000);
    }
    if (unsupported) {
      log.info(`updates off: ${unsupported}`);
      this.emit();
      return;
    }
    this.updater = this.configure();
    this.schedule(FIRST_CHECK_DELAY_MS);
    this.emit();
  }

  private configure(): AppUpdater {
    // electron-updater picks the platform's updater (MacUpdater, NsisUpdater) on first access.
    const u = electronUpdater.autoUpdater;
    u.logger = { info: (m?: unknown) => log.info(String(m)), warn: (m?: unknown) => log.warn(String(m)), error: (m?: unknown) => log.error(String(m)), debug: () => undefined };
    u.autoDownload = true;
    u.autoInstallOnAppQuit = true;
    u.autoRunAppAfterInstall = true;
    u.allowPrerelease = false;
    u.allowDowngrade = false;
    u.fullChangelog = false;
    // Releases carry no blockmaps: download the zip whole rather than ask for files that aren't there.
    u.disableDifferentialDownload = true;
    // Windows: the full installer only (no web installer packages).
    u.disableWebInstaller = true;
    // Never create or send the random per-install id (only used for staged rollouts, which Wayward doesn't do).
    (u as unknown as { stagingUserIdPromise: { value: Promise<string> } }).stagingUserIdPromise = { value: Promise.resolve(NIL_UUID) };
    u.setFeedURL({ provider: 'custom', updateProvider: WaywardGitHubProvider, owner: UPDATE_REPO.owner, repo: UPDATE_REPO.repo } as CustomPublishOptions);

    u.on('checking-for-update', () => this.dispatch({ kind: 'check-started', at: Date.now() }));
    u.on('update-available', (info: UpdateInfo) => {
      log.info(`update available: ${info.version}`);
      this.dispatch({ kind: 'available', version: info.version, notes: releaseNotesToText(info.releaseNotes), at: Date.now() });
      if (this.manual) this.hooks.onManualResult({ kind: 'downloading', version: info.version });
      // Still "manual" until the download ends, so a failure is reported too.
    });
    u.on('update-not-available', (info: UpdateInfo) => {
      this.inFlight = false;
      this.lastFailed = false;
      this.dispatch({ kind: 'not-available', at: Date.now() });
      this.scheduled();
      if (this.manual) {
        this.manual = false;
        this.hooks.onManualResult({ kind: 'up-to-date', version: info?.version ?? this.status.currentVersion });
      }
    });
    u.on('download-progress', (p: ProgressInfo) => this.dispatch({ kind: 'progress', percent: p.percent }));
    u.on('update-downloaded', (e: UpdateDownloadedEvent) => {
      log.info(`update ${e.version} downloaded`);
      this.inFlight = false;
      this.lastFailed = false;
      this.manual = false;
      this.dispatch({ kind: 'downloaded', version: e.version, notes: releaseNotesToText(e.releaseNotes), at: Date.now() });
      this.scheduled();
    });
    u.on('error', (error: Error) => {
      const message = friendlyUpdateError(error);
      log.warn(`update failed: ${message}`, error);
      this.inFlight = false;
      this.lastFailed = true;
      const wasManual = this.manual;
      const wasInstalling = this.installing;
      this.manual = false;
      this.installing = false;
      this.dispatch({ kind: 'failed', message, at: Date.now() });
      this.scheduled();
      if (wasInstalling && this.shutDown) this.relaunchAfterFailure(message);
      else if (wasInstalling) this.hooks.onInstallFailed(message);
      else if (wasManual) this.hooks.onManualResult({ kind: 'failed', message });
    });
    return u;
  }

  /** Check for Updates…: the user asked, so it runs with automatic checks off and always answers. */
  checkNow(): void {
    const s = this.status;
    if (s.state === 'unsupported') {
      this.hooks.onManualResult({ kind: 'unsupported', message: s.unsupported ?? 'dev' });
      return;
    }
    if (s.state === 'ready' && s.version) {
      this.hooks.onManualResult({ kind: 'ready', version: s.version });
      return;
    }
    if (s.state === 'downloading' && s.version) {
      this.hooks.onManualResult({ kind: 'downloading', version: s.version });
      return;
    }
    this.manual = true;
    if (!this.check(true)) {
      // Already checking: the result comes with that check.
      log.info('check already in progress');
    }
  }

  private check(manual: boolean): boolean {
    if (!this.updater || !shouldCheck({ status: this.status, manual, inFlight: this.inFlight })) return false;
    this.inFlight = true;
    this.lastAttemptAt = Date.now();
    log.info(manual ? 'checking for updates (asked)' : 'checking for updates');
    // Failures of the check and of the download that follows arrive as 'error' events.
    this.updater
      .checkForUpdates()
      .then((result) => result?.downloadPromise?.catch(() => undefined))
      .catch(() => undefined);
    return true;
  }

  setAutomatic(on: boolean): void {
    if (this.status.automatic === on) return;
    log.info(`automatic update checks ${on ? 'on' : 'off'}`);
    this.dispatch({ kind: 'automatic', on });
    if (this.updater) this.schedule(REENABLE_DELAY_MS);
  }

  /** Remember (or forget) that the user wants to restart once Wayward is idle. */
  queueInstall(on: boolean): void {
    this.dispatch({ kind: 'install-queued', on });
  }

  /**
   * Shut Wayward down as on any quit (core, mic, windows), then let
   * Squirrel.Mac swap the app (Windows: run the new installer silently) and
   * relaunch it. If that fails, the current version relaunches and says why.
   */
  async install(): Promise<boolean> {
    if (!this.updater || this.status.state !== 'ready' || this.installing) return false;
    this.installing = true;
    log.info(`restarting to install ${this.status.version}`);
    this.clearTimers();
    try {
      await this.prepareQuit();
    } catch (error) {
      log.warn('shutdown before the update failed; installing anyway', error);
    }
    this.shutDown = true;
    // Squirrel.Mac may still be unpacking the zip; if it never quits us, don't sit there shut down.
    // On Windows the installer runs with /S --updated --force-run, per user, so no UAC prompt.
    const os = process.platform === 'win32' ? t('The installer') : 'macOS';
    setTimeout(() => this.relaunchAfterFailure(t('{0} didn’t finish installing the update in time. It wasn’t installed.', os)), INSTALL_TIMEOUT_MS);
    try {
      this.updater.quitAndInstall(true, true);
      return true;
    } catch (error) {
      this.installing = false;
      log.error('quitAndInstall failed', error);
      this.relaunchAfterFailure(friendlyUpdateError(error));
      return false;
    }
  }

  private relaunchAfterFailure(message: string): void {
    log.warn(`update not installed; relaunching ${this.status.currentVersion}`);
    const args = process.argv.slice(1).filter((a) => !a.startsWith(FAILED_ARG));
    app.relaunch({ args: [...args, `${FAILED_ARG}${encodeURIComponent(message)}`] });
    app.exit(0);
  }

  dispose(): void {
    this.clearTimers();
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private schedule(firstDelay: number): void {
    this.clearTimers();
    if (!this.status.automatic) {
      this.dispatch({ kind: 'scheduled', at: null });
      return;
    }
    this.firstTimer = setTimeout(() => this.tick(), firstDelay);
    // Ticking, rather than one long timer, catches up after the Mac slept.
    this.tickTimer = setInterval(() => this.tick(), CHECK_TICK_MS);
    this.dispatch({ kind: 'scheduled', at: Date.now() + firstDelay });
  }

  private tick(): void {
    if (!this.status.automatic) return;
    if (isCheckDue({ lastAttemptAt: this.lastAttemptAt, lastFailed: this.lastFailed, now: Date.now() })) this.check(false);
    this.scheduled();
  }

  private scheduled(): void {
    if (!this.status.automatic || this.lastAttemptAt === null) return;
    this.dispatch({ kind: 'scheduled', at: this.lastAttemptAt + (this.lastFailed ? RETRY_INTERVAL_MS : CHECK_INTERVAL_MS) });
  }

  private clearTimers(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.firstTimer = null;
    this.tickTimer = null;
  }

  private dispatch(event: UpdateEvent): void {
    const next = reduceUpdateStatus(this.status, event);
    if (next === this.status) return;
    this.status = next;
    this.emit();
  }

  private emit(): void {
    this.hooks.onStatus(this.status);
  }
}
