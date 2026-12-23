// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Self-update logic that runs without Electron or the network: versions,
 * the status reducer, when to check, prompt and install, notes and errors,
 * prefs sanitizing, the WaywardDriver refresh plan and the update feed files.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseUpdateInfo } from 'electron-updater/out/providers/Provider.js';

import type { UpdateStatus } from '../src/shared/ipc.ts';
import { DEFAULT_PREFS, PrefsStore, sanitizePrefsPatch } from '../src/main/prefs.ts';
import {
  CHECK_INTERVAL_MS,
  RETRY_INTERVAL_MS,
  UPDATE_REPO,
  compareVersions,
  driverRefreshPlan,
  friendlyUpdateError,
  initialUpdateStatus,
  isCheckDue,
  isReleaseSigned,
  isNewerVersion,
  nextUpdateStep,
  notesExcerpt,
  reduceUpdateStatus,
  releaseNotesToText,
  releasePageUrl,
  restartRequest,
  shouldCheck,
  stripIdentifyingHeaders,
  unsupportedReasonText,
  updateSupport,
  type UpdateEvent,
} from '../src/main/updater-core.ts';
import { UPDATE_OWNER, UPDATE_REPO as FEED_REPO, appUpdateYml, latestMacYml, latestWindowsYml, sha512Base64, writeLatestMacYml, writeLatestWindowsYml } from '../../../scripts/update-feed.ts';

const base = (over: Partial<UpdateStatus> = {}): UpdateStatus => ({ ...initialUpdateStatus({ currentVersion: '0.1.0', automatic: true, unsupported: null }), ...over });
const run = (events: UpdateEvent[], start = base()) => events.reduce(reduceUpdateStatus, start);

describe('versions', () => {
  it('orders releases, pre-releases and build metadata like semver', () => {
    assert.equal(compareVersions('0.2.0', '0.1.0'), 1);
    assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
    assert.equal(compareVersions('v0.1.0', '0.1.0'), 0);
    assert.equal(compareVersions('0.1.10', '0.1.9'), 1);
    assert.equal(compareVersions('1.0.0', '0.99.99'), 1);
    assert.equal(compareVersions('0.2.0-beta.1', '0.2.0'), -1);
    assert.equal(compareVersions('0.2.0-beta.2', '0.2.0-beta.10'), -1);
    assert.equal(compareVersions('0.2.0-alpha', '0.2.0-beta'), -1);
    assert.equal(compareVersions('0.2.0-1', '0.2.0-alpha'), -1);
    assert.equal(compareVersions('0.2.0+build.5', '0.2.0'), 0);
    assert.equal(compareVersions('0.2', '0.1.0'), null);
    assert.equal(compareVersions('latest', '0.1.0'), null);
  });

  it('counts only strictly newer versions as updates', () => {
    assert.equal(isNewerVersion('0.1.1', '0.1.0'), true);
    assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);
    assert.equal(isNewerVersion('0.0.9', '0.1.0'), false);
    assert.equal(isNewerVersion('garbage', '0.1.0'), false);
  });

  it('links to the release page on github.com only', () => {
    assert.equal(releasePageUrl('0.2.0'), 'https://github.com/alecjhalpin/Wayward/releases/tag/v0.2.0');
    assert.equal(releasePageUrl('v0.2.0'), 'https://github.com/alecjhalpin/Wayward/releases/tag/v0.2.0');
    assert.equal(releasePageUrl('../../evil'), 'https://github.com/alecjhalpin/Wayward/releases');
    assert.equal(releasePageUrl(null), 'https://github.com/alecjhalpin/Wayward/releases');
  });
});

describe('support', () => {
  const signed = 'Executable=/Applications/Wayward.app/Contents/MacOS/Wayward\nAuthority=Developer ID Application: Test Fixture (TEST123456)\nAuthority=Developer ID Certification Authority\nTeamIdentifier=TEST123456';
  const opts = { packaged: true, platform: 'darwin', execPath: '/Applications/Wayward.app/Contents/MacOS/Wayward', codesignOutput: () => signed };

  it('needs a packaged, Developer ID signed app outside the DMG', () => {
    assert.equal(updateSupport(opts), 'unsigned');
    assert.equal(updateSupport({ ...opts, packaged: false }), 'dev');
    assert.equal(updateSupport({ ...opts, platform: 'linux' }), 'platform');
    assert.equal(updateSupport({ ...opts, execPath: '/Volumes/Wayward/Wayward.app/Contents/MacOS/Wayward' }), 'not-installed');
    assert.equal(updateSupport({ ...opts, execPath: '/private/var/folders/x/AppTranslocation/ABC/d/Wayward.app/Contents/MacOS/Wayward' }), 'not-installed');
    assert.equal(updateSupport({ ...opts, codesignOutput: () => 'Signature=adhoc\nTeamIdentifier=not set' }), 'unsigned');
  });

  it('reads codesign output: a Developer ID from the release team', () => {
    assert.equal(isReleaseSigned(signed, ''), false);
    assert.equal(isReleaseSigned(signed, 'TEST123456'), true);
    assert.equal(isReleaseSigned('Signature=adhoc'), false);
    assert.equal(isReleaseSigned('Authority=Apple Development: someone\nTeamIdentifier=TEST123456', 'TEST123456'), false);
    // A fork signed by another team could never install our updates.
    assert.equal(isReleaseSigned('Authority=Developer ID Application: Someone Else (ABCDE12345)\nTeamIdentifier=ABCDE12345', 'TEST123456'), false);
  });

  it('on Windows, needs a copy the installer put in place (not the portable zip)', () => {
    const win = { packaged: true, platform: 'win32', execPath: 'C:\\Users\\a\\AppData\\Local\\Programs\\Wayward\\Wayward.exe', codesignOutput: () => assert.fail('no codesign on Windows') };
    assert.equal(updateSupport({ ...win, windowsInstalled: () => true }), null);
    assert.equal(updateSupport({ ...win, windowsInstalled: () => false }), 'not-installed');
    assert.equal(updateSupport(win), 'not-installed');
    assert.equal(updateSupport({ ...win, packaged: false, windowsInstalled: () => true }), 'dev');
    assert.match(unsupportedReasonText('not-installed', 'win32'), /installer/);
    assert.match(unsupportedReasonText('not-installed', 'darwin'), /Applications/);
  });

  it('does not run codesign for builds that are out anyway', () => {
    let ran = false;
    updateSupport({ ...opts, packaged: false, codesignOutput: () => ((ran = true), signed) });
    assert.equal(ran, false);
  });
});

describe('status reducer', () => {
  it('goes idle → checking → downloading → ready', () => {
    const s = run([
      { kind: 'check-started', at: 1 },
      { kind: 'available', version: '0.2.0', notes: 'Faster.', at: 2 },
      { kind: 'progress', percent: 41.6 },
    ]);
    assert.equal(s.state, 'downloading');
    assert.equal(s.version, '0.2.0');
    assert.equal(s.percent, 42);
    assert.equal(s.releaseUrl, 'https://github.com/alecjhalpin/Wayward/releases/tag/v0.2.0');
    const ready = reduceUpdateStatus(s, { kind: 'downloaded', version: '0.2.0', notes: null, at: 3 });
    assert.equal(ready.state, 'ready');
    assert.equal(ready.notes, 'Faster.');
    assert.equal(ready.percent, 100);
  });

  it('treats an offered version that is not newer as up to date', () => {
    const s = run([{ kind: 'check-started', at: 1 }, { kind: 'available', version: '0.1.0', notes: null, at: 2 }]);
    assert.equal(s.state, 'idle');
    assert.equal(s.version, null);
    assert.equal(s.lastCheckedAt, 2);
    assert.equal(reduceUpdateStatus(base(), { kind: 'downloaded', version: '0.0.9', notes: null, at: 1 }).state, 'idle');
  });

  it('records failures in plain words and recovers on the next check', () => {
    const failed = run([{ kind: 'check-started', at: 1 }, { kind: 'failed', message: 'Couldn’t reach GitHub.', at: 2 }]);
    assert.equal(failed.state, 'error');
    assert.equal(failed.error, 'Couldn’t reach GitHub.');
    const again = run([{ kind: 'check-started', at: 3 }, { kind: 'not-available', at: 4 }], failed);
    assert.equal(again.state, 'idle');
    assert.equal(again.error, null);
  });

  it('keeps a download or a ready update through a later check', () => {
    const ready = run([{ kind: 'available', version: '0.2.0', notes: null, at: 1 }, { kind: 'downloaded', version: '0.2.0', notes: null, at: 2 }]);
    assert.equal(reduceUpdateStatus(ready, { kind: 'check-started', at: 3 }), ready);
    assert.equal(reduceUpdateStatus(ready, { kind: 'not-available', at: 3 }).state, 'ready');
    assert.equal(reduceUpdateStatus(ready, { kind: 'progress', percent: 10 }), ready);
  });

  it('drops a ready update that Squirrel.Mac failed to stage', () => {
    const ready = run([{ kind: 'available', version: '0.2.0', notes: null, at: 1 }, { kind: 'downloaded', version: '0.2.0', notes: null, at: 2 }, { kind: 'install-queued', on: true }]);
    const failed = reduceUpdateStatus(ready, { kind: 'failed', message: 'macOS refused it', at: 3 });
    assert.equal(failed.state, 'error');
    assert.equal(failed.installQueued, false);
  });

  it('never leaves unsupported, but still follows the setting', () => {
    const off = initialUpdateStatus({ currentVersion: '0.1.0', automatic: true, unsupported: 'dev' });
    assert.equal(off.state, 'unsupported');
    assert.equal(run([{ kind: 'check-started', at: 1 }, { kind: 'available', version: '9.0.0', notes: null, at: 2 }], off).state, 'unsupported');
    assert.equal(reduceUpdateStatus(off, { kind: 'automatic', on: false }).automatic, false);
  });

  it('queues a restart only while an update is ready', () => {
    assert.equal(reduceUpdateStatus(base(), { kind: 'install-queued', on: true }).installQueued, false);
    const ready = run([{ kind: 'available', version: '0.2.0', notes: null, at: 1 }, { kind: 'downloaded', version: '0.2.0', notes: null, at: 2 }]);
    assert.equal(reduceUpdateStatus(ready, { kind: 'install-queued', on: true }).installQueued, true);
  });

  it('clears the next check when automatic checks go off', () => {
    const s = run([{ kind: 'scheduled', at: 99 }, { kind: 'automatic', on: false }]);
    assert.equal(s.automatic, false);
    assert.equal(s.nextCheckAt, null);
  });
});

describe('when to check', () => {
  it('checks at once the first time, then every few hours, sooner after a failure', () => {
    assert.equal(isCheckDue({ lastAttemptAt: null, lastFailed: false, now: 0 }), true);
    assert.equal(isCheckDue({ lastAttemptAt: 0, lastFailed: false, now: CHECK_INTERVAL_MS - 1 }), false);
    assert.equal(isCheckDue({ lastAttemptAt: 0, lastFailed: false, now: CHECK_INTERVAL_MS }), true);
    assert.equal(isCheckDue({ lastAttemptAt: 0, lastFailed: true, now: RETRY_INTERVAL_MS }), true);
    assert.ok(RETRY_INTERVAL_MS < CHECK_INTERVAL_MS);
  });

  it('runs automatic checks only when on, manual ones always, never twice at once', () => {
    assert.equal(shouldCheck({ status: base(), manual: false, inFlight: false }), true);
    assert.equal(shouldCheck({ status: base({ automatic: false }), manual: false, inFlight: false }), false);
    assert.equal(shouldCheck({ status: base({ automatic: false }), manual: true, inFlight: false }), true);
    assert.equal(shouldCheck({ status: base(), manual: true, inFlight: true }), false);
    assert.equal(shouldCheck({ status: base({ state: 'downloading' }), manual: true, inFlight: false }), false);
    assert.equal(shouldCheck({ status: base({ state: 'ready' }), manual: true, inFlight: false }), false);
    assert.equal(shouldCheck({ status: base({ state: 'unsupported', unsupported: 'dev' }), manual: true, inFlight: false }), false);
    assert.equal(shouldCheck({ status: base({ state: 'error' }), manual: false, inFlight: false }), true);
  });
});

describe('when to prompt and install', () => {
  const ready = base({ state: 'ready', version: '0.2.0' });

  it('prompts once, only while Wayward is idle and the HUD is hidden', () => {
    assert.equal(nextUpdateStep({ status: ready, promptedVersion: null, busy: false, hudHidden: true }), 'prompt');
    assert.equal(nextUpdateStep({ status: ready, promptedVersion: null, busy: true, hudHidden: true }), 'wait');
    assert.equal(nextUpdateStep({ status: ready, promptedVersion: null, busy: false, hudHidden: false }), 'wait');
    assert.equal(nextUpdateStep({ status: ready, promptedVersion: '0.2.0', busy: false, hudHidden: true }), 'none');
    assert.equal(nextUpdateStep({ status: ready, promptedVersion: '0.1.5', busy: false, hudHidden: true }), 'prompt');
    assert.equal(nextUpdateStep({ status: base({ state: 'downloading', version: '0.2.0' }), promptedVersion: null, busy: false, hudHidden: true }), 'none');
  });

  it('installs a queued restart only once the task is over', () => {
    const queued = { ...ready, installQueued: true };
    assert.equal(nextUpdateStep({ status: queued, promptedVersion: '0.2.0', busy: true, hudHidden: false }), 'wait');
    assert.equal(nextUpdateStep({ status: queued, promptedVersion: '0.2.0', busy: false, hudHidden: false }), 'wait');
    assert.equal(nextUpdateStep({ status: queued, promptedVersion: '0.2.0', busy: false, hudHidden: true }), 'install');
  });

  it('never interrupts a running task on Restart to Update', () => {
    assert.equal(restartRequest({ status: ready, busy: false }), 'install');
    assert.equal(restartRequest({ status: ready, busy: true }), 'queue');
    assert.equal(restartRequest({ status: base(), busy: false }), 'none');
  });
});

describe('release notes', () => {
  const feedHtml =
    '<h2>What&#39;s Changed</h2><ul><li>Faster wake word by <a href="https://github.com/x">@henri</a> in <a href="https://github.com/alecjhalpin/Wayward/pull/12">https://github.com/alecjhalpin/Wayward/pull/12</a></li><li>Fix the &amp; key in Safari</li></ul><p><strong>Full Changelog</strong>: <a href="https://github.com/alecjhalpin/Wayward/compare/v0.1.0...v0.2.0">https://github.com/alecjhalpin/Wayward/compare/v0.1.0...v0.2.0</a></p>';

  it('turns GitHub’s HTML notes into text', () => {
    const text = releaseNotesToText(feedHtml)!;
    assert.match(text, /^## What's Changed/);
    assert.match(text, /- Fix the & key in Safari/);
    assert.equal(releaseNotesToText([{ version: '0.2.0', note: '<p>One</p>' }, { version: '0.1.9', note: 'Two' }]), 'One\n\nTwo');
    assert.equal(releaseNotesToText(''), null);
    assert.equal(releaseNotesToText(null), null);
  });

  it('makes a short excerpt without headings, links or credits', () => {
    const excerpt = notesExcerpt(releaseNotesToText(feedHtml));
    assert.equal(excerpt, 'Faster wake word · Fix the & key in Safari');
    assert.equal(notesExcerpt(null), '');
    const long = notesExcerpt('- ' + 'word '.repeat(80), 60);
    assert.ok(long.length <= 60, long);
    assert.ok(long.endsWith('…'));
  });
});

describe('errors', () => {
  it('says what went wrong in words a user can act on', () => {
    assert.match(friendlyUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED')), /reach GitHub/);
    assert.match(friendlyUpdateError(Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' })), /reach GitHub/);
    assert.match(friendlyUpdateError(Object.assign(new Error('Cannot find latest-mac.yml in the latest release artifacts'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })), /no Mac update files/);
    assert.match(friendlyUpdateError(Object.assign(new Error('No published versions on GitHub'), { code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' })), /No Wayward release/);
    assert.match(friendlyUpdateError(new Error('sha512 checksum mismatch, expected abc, got def')), /damaged/);
    assert.match(friendlyUpdateError(new Error('Code signature at URL file:///… did not pass validation: code failed to satisfy specified code requirement(s)')), /isn’t signed by Wayward’s developer/);
    assert.match(friendlyUpdateError(new Error('Cannot update while running on a read-only volume'), 'darwin'), /Applications/);
    assert.match(friendlyUpdateError(Object.assign(new Error('Cannot find latest.yml in the latest release artifacts'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }), 'win32'), /no Windows update files/);
    assert.match(friendlyUpdateError(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }), 'win32'), /installer/);
    assert.match(friendlyUpdateError(new Error('HttpError: 403 Forbidden rate limit exceeded')), /limiting/);
    assert.match(friendlyUpdateError(new Error('Something odd\nstack…')), /^The update failed: Something odd$/);
    assert.match(friendlyUpdateError(undefined), /unknown reason/);
  });
});

describe('privacy', () => {
  it('drops electron-updater’s per-install id header', () => {
    assert.deepEqual(stripIdentifyingHeaders({ 'x-user-staging-id': 'abc', accept: 'application/json' }), { accept: 'application/json' });
    assert.equal(stripIdentifyingHeaders({ 'X-User-Staging-Id': 'abc' }), null);
    assert.equal(stripIdentifyingHeaders(null), null);
  });

  it('points the app and the feed at the same repository', () => {
    assert.equal(UPDATE_REPO.owner, UPDATE_OWNER);
    assert.equal(UPDATE_REPO.repo, FEED_REPO);
  });
});

describe('prefs', () => {
  it('keeps only known keys with the right types', () => {
    assert.deepEqual(sanitizePrefsPatch({ autoUpdate: false }), { autoUpdate: false });
    assert.deepEqual(sanitizePrefsPatch({ autoUpdate: 'no' }), {});
    assert.deepEqual(sanitizePrefsPatch({ entryHotkey: 'ctrl+alt+k', other: 1 }), { entryHotkey: 'ctrl+alt+k' });
    assert.deepEqual(sanitizePrefsPatch({ entryHotkey: 'alt+k' }), {});
    assert.deepEqual(sanitizePrefsPatch(null), {});
    assert.deepEqual(sanitizePrefsPatch('autoUpdate'), {});
  });

  it('checks for updates by default and remembers the choice and the last version', () => {
    assert.equal(DEFAULT_PREFS.autoUpdate, true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-prefs-'));
    try {
      const store = new PrefsStore(dir);
      assert.equal(store.prefs.autoUpdate, true);
      store.setPrefs({ autoUpdate: false });
      store.setMeta({ lastRunVersion: '0.1.0', driverPlistHash: 'a'.repeat(64) });
      const again = new PrefsStore(dir);
      assert.equal(again.prefs.autoUpdate, false);
      assert.equal(again.prefs.entryHotkey, 'ctrl+alt+k');
      assert.deepEqual(again.meta, { lastRunVersion: '0.1.0', driverPlistHash: 'a'.repeat(64) });
      // A hand-edited file with junk falls back to defaults for those keys.
      fs.writeFileSync(path.join(dir, 'app-prefs.json'), JSON.stringify({ prefs: { autoUpdate: 'yes', entryHotkey: 5 }, meta: { lastRunVersion: 7, driverPlistHash: 'nope' } }));
      const junk = new PrefsStore(dir);
      assert.deepEqual(junk.prefs, DEFAULT_PREFS);
      assert.deepEqual(junk.meta, {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WaywardDriver after an update', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);

  it('restarts the driver when the app version changed', () => {
    assert.equal(driverRefreshPlan({ previousVersion: '0.1.0', currentVersion: '0.2.0', previousPlistHash: h1, plistHash: h1 }), 'restart');
    // First run of a build with this code (or a fresh install): restart if one is registered.
    assert.equal(driverRefreshPlan({ previousVersion: null, currentVersion: '0.2.0', previousPlistHash: null, plistHash: h1 }), 'restart');
  });

  it('re-registers when the launchd plist changed', () => {
    assert.equal(driverRefreshPlan({ previousVersion: '0.1.0', currentVersion: '0.2.0', previousPlistHash: h1, plistHash: h2 }), 'reregister');
  });

  it('does nothing on an ordinary launch', () => {
    assert.equal(driverRefreshPlan({ previousVersion: '0.2.0', currentVersion: '0.2.0', previousPlistHash: h1, plistHash: h1 }), 'none');
    assert.equal(driverRefreshPlan({ previousVersion: '0.2.0', currentVersion: '0.2.0', previousPlistHash: null, plistHash: h1 }), 'none');
  });
});

describe('update feed files', () => {
  it('writes a latest-mac.yml that electron-updater reads back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-feed-'));
    try {
      const zip = path.join(dir, 'Wayward-0.2.0-arm64.zip');
      fs.writeFileSync(zip, crypto.randomBytes(4096));
      const yml = writeLatestMacYml(zip, '0.2.0', new Date('2026-12-17T10:00:00Z'));
      assert.equal(path.basename(yml), 'latest-mac.yml');
      const info = parseUpdateInfo(fs.readFileSync(yml, 'utf8'), 'latest-mac.yml', new URL('https://github.com/alecjhalpin/Wayward/releases/download/v0.2.0/latest-mac.yml'));
      assert.equal(info.version, '0.2.0');
      assert.equal(info.files.length, 1);
      assert.equal(info.files[0]!.url, 'Wayward-0.2.0-arm64.zip');
      assert.equal(info.files[0]!.sha512, sha512Base64(zip));
      assert.equal(info.files[0]!.size, 4096);
      assert.equal(info.releaseDate, '2026-12-17T10:00:00.000Z');
      // The sha512 electron-updater checks is base64 of the raw digest.
      assert.equal(info.files[0]!.sha512, crypto.createHash('sha512').update(fs.readFileSync(zip)).digest('base64'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps version strings strings and refuses bad entries', () => {
    const sha = crypto.createHash('sha512').update('x').digest('base64');
    const yml = latestMacYml({ version: '1.0.0', zipName: 'Wayward-1.0.0-arm64.zip', sha512: sha, size: 1, releaseDate: '2026-12-17T10:00:00.000Z' });
    assert.match(yml, /^version: '1\.0\.0'$/m);
    assert.throws(() => latestMacYml({ version: '1.0', zipName: 'Wayward.zip', sha512: sha, size: 1, releaseDate: '' }), /version/);
    assert.throws(() => latestMacYml({ version: '1.0.0', zipName: 'dir/Wayward.zip', sha512: sha, size: 1, releaseDate: '' }), /zip name/);
    assert.throws(() => latestMacYml({ version: '1.0.0', zipName: 'Wayward 1.zip', sha512: sha, size: 1, releaseDate: '' }), /zip name/);
    assert.throws(() => latestMacYml({ version: '1.0.0', zipName: 'Wayward.zip', sha512: 'abc', size: 1, releaseDate: '' }), /sha512/);
    assert.throws(() => latestMacYml({ version: '1.0.0', zipName: 'Wayward.zip', sha512: sha, size: 0, releaseDate: '' }), /size/);
  });

  it('writes a Windows latest.yml naming the installer, that electron-updater reads back', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-feed-'));
    try {
      const exe = path.join(dir, 'Wayward-Setup-0.2.0-x64.exe');
      fs.writeFileSync(exe, crypto.randomBytes(2048));
      const yml = writeLatestWindowsYml(exe, '0.2.0', new Date('2026-12-17T10:00:00Z'));
      assert.equal(path.basename(yml), 'latest.yml');
      const info = parseUpdateInfo(fs.readFileSync(yml, 'utf8'), 'latest.yml', new URL('https://github.com/alecjhalpin/Wayward/releases/download/v0.2.0/latest.yml'));
      assert.equal(info.version, '0.2.0');
      assert.equal(info.files.length, 1);
      assert.equal(info.files[0]!.url, 'Wayward-Setup-0.2.0-x64.exe');
      assert.equal(info.files[0]!.sha512, sha512Base64(exe));
      assert.equal(info.files[0]!.size, 2048);
      const sha = sha512Base64(exe);
      assert.throws(() => latestWindowsYml({ version: '0.2.0', installerName: 'Wayward.zip', sha512: sha, size: 1, releaseDate: '' }), /installer name/);
      assert.throws(() => latestWindowsYml({ version: '0.2.0', installerName: 'Wayward Setup.exe', sha512: sha, size: 1, releaseDate: '' }), /installer name/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the cache folder in app-update.yml', () => {
    const yml = appUpdateYml();
    assert.match(yml, /^updaterCacheDirName: 'wayward-updater'$/m);
    assert.match(yml, /^owner: 'alecjhalpin'$/m);
    assert.match(yml, /^repo: 'Wayward'$/m);
  });
});
