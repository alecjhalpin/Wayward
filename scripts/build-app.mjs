// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Builds, signs and (optionally) notarizes Wayward.app.
 *
 *   npm run build:app
 *
 * Output: release/mac-arm64/Wayward.app, release/Wayward-<version>-arm64.zip and
 * release/latest-mac.yml (the self-update feed entry for that zip; see docs/RELEASING.md)
 *
 * Environment:
 *   WAYWARD_SIGN_IDENTITY    codesign identity (default: ad-hoc);
 *                           "-" builds an ad-hoc signed app (no Developer ID, not notarizable) for
 *                           local testing and CI.
 *   APPLE_KEYCHAIN_PROFILE  notarytool keychain profile; when set, the app is notarized and stapled.
 *   APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID
 *                           notarytool Apple ID credentials (the release workflow's alternative to the API key).
 *   APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER
 *                           alternatively, an App Store Connect API key (.p8 path, key ID, issuer ID)
 *                           for notarytool, as used by the release workflow. Takes precedence over
 *                           APPLE_KEYCHAIN_PROFILE when all three are set.
 *   WAYWARD_LLAMA_DIR        llama.cpp build to bundle (default ~/.unsloth/llama.cpp/build/bin,
 *                           then ~/.minnow/models-runtime/llama-cpp).
 *   WAYWARD_SKIP_ZIP=1       skip the zip.
 *
 * Decisions:
 * - asar is off. The core runs as an ESM utilityProcess entry, the voice child is
 *   forked with ELECTRON_RUN_AS_NODE, and sherpa-onnx loads .node/.dylib files by real
 *   path. Inside asar those would all need unpacking, which leaves little to pack.
 *   The whole bundle is sealed by the code signature, so asar adds no integrity.
 * - The app is staged from apps/desktop/dist into apps/desktop/out/stage with a
 *   dependency-free package.json, so electron-builder never runs npm or touches the
 *   workspace. Electron comes from node_modules/electron/dist. Electron downloads that
 *   lazily, so a fresh checkout (CI) fetches it once through electron's own install.js.
 * - Native pieces that arrive already signed with our Developer ID (WaywardDriver.app
 *   and wayward-bridge, which carry their own entitlements) are left as they are and
 *   excluded from electron-builder's signing pass; anything unsigned or signed by
 *   someone else is re-signed here with --preserve-metadata=entitlements first.
 *   Everything else (Electron, sherpa-onnx, llama.cpp) is signed inside-out by
 *   electron-builder (@electron/osx-sign) with the hardened runtime.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import builder from 'electron-builder';

import { buildDesktop } from './build-desktop.mjs';
import { appUpdateYml, writeLatestMacYml } from './update-feed.ts';

const { build, Platform, Arch } = builder;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'apps', 'desktop');
const DIST = path.join(APP_DIR, 'dist');
const STAGE = path.join(APP_DIR, 'out', 'stage');
const BUILD = path.join(ROOT, 'build');
const RELEASE = path.join(ROOT, 'release');
const DRIVER = path.join(ROOT, 'native', 'driver-macos');
const HOME = os.homedir();

const DEFAULT_IDENTITY = '-';
const IDENTITY = process.env.WAYWARD_SIGN_IDENTITY ?? DEFAULT_IDENTITY;
/** True for a Developer ID (or other real) identity; false for an ad-hoc build. */
const SIGN = IDENTITY !== '-' && IDENTITY !== '';
const TEAM = IDENTITY.match(/\(([A-Z0-9]{10})\)\s*$/)?.[1] ?? null;

const LLAMA_DIRS = [path.join(HOME, '.unsloth', 'llama.cpp', 'build', 'bin'), path.join(HOME, '.minnow', 'models-runtime', 'llama-cpp')];
const LLAMA_LICENSES = [path.join(HOME, '.unsloth', 'llama.cpp', 'LICENSE')];

const warnings = [];
const included = [];

function step(message) {
  process.stdout.write(`\n\x1b[1m▸ ${message}\x1b[0m\n`);
}
function note(message) {
  process.stdout.write(`  ${message}\n`);
}
function warn(message) {
  warnings.push(message);
  process.stderr.write(`  \x1b[33mwarn\x1b[0m ${message}\n`);
}
function run(cmd, args, { allowFail = false, quiet = false } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (!quiet && out) note(out.split('\n').join('\n  '));
  if (r.status !== 0 && !allowFail) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}):\n${out}`);
  return { ok: r.status === 0, out };
}
function ditto(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.rmSync(to, { recursive: true, force: true });
  execFileSync('/usr/bin/ditto', [from, to]);
}

// ---------------------------------------------------------------------------
// 1. Bundles and staging

async function stage() {
  step('Bundling (production)');
  const { missing } = await buildDesktop({ production: true });
  for (const name of missing ?? []) warn(`bundle skipped: ${name}`);
  if (!fs.existsSync(path.join(DIST, 'core.js'))) warn('dist/core.js is missing: the app will show "engine missing" and only demo mode works');

  step('Staging app');
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
  const manifest = {
    name: 'wayward',
    productName: 'Wayward',
    version: pkg.version,
    description: pkg.description,
    author: 'Wayward contributors',
    main: 'dist/main.js',
    type: 'module',
    private: true,
  };
  fs.writeFileSync(path.join(STAGE, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.cpSync(DIST, path.join(STAGE, 'dist'), {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const rel = path.relative(DIST, src);
      if (rel === 'resources' || rel.startsWith(`resources${path.sep}`)) return false; // dev symlinks
      return !src.endsWith('.map');
    },
  });
  note(`staged ${path.relative(ROOT, STAGE)} (version ${pkg.version})`);
  return pkg.version;
}

// ---------------------------------------------------------------------------
// 2. Extras copied into the bundle after electron-builder lays it out

function llamaSourceDir() {
  const candidates = process.env.WAYWARD_LLAMA_DIR ? [process.env.WAYWARD_LLAMA_DIR] : LLAMA_DIRS;
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'llama-server'))) ?? null;
}

function linkedLibraries(file) {
  const out = execFileSync('/usr/bin/otool', ['-L', file], { encoding: 'utf8' });
  return out
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(' (compatibility')[0].trim())
    .filter(Boolean);
}

/** Copies llama-server and the dylibs it links (transitively), nothing else. */
function copyLlama(dest) {
  const src = llamaSourceDir();
  if (!src) {
    warn(`no llama.cpp runtime found (looked in ${LLAMA_DIRS.join(', ')}); the app will look for one at run time`);
    return;
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const queue = ['llama-server'];
  const copied = new Set();
  while (queue.length) {
    const name = queue.shift();
    if (copied.has(name)) continue;
    const from = path.join(src, name);
    if (!fs.existsSync(from)) throw new Error(`llama runtime: ${name} is linked but missing from ${src}`);
    fs.copyFileSync(from, path.join(dest, name)); // follows symlinks: one real file per linked name
    fs.chmodSync(path.join(dest, name), 0o755);
    copied.add(name);
    for (const lib of linkedLibraries(from)) {
      const m = lib.match(/^@(?:rpath|loader_path|executable_path)\/(.+)$/);
      if (m) queue.push(m[1]);
      else if (!lib.startsWith('/System/Library/') && !lib.startsWith('/usr/lib/')) throw new Error(`llama runtime: ${name} links ${lib}, which other Macs won't have`);
    }
  }
  const license = [path.join(src, 'LICENSE'), ...LLAMA_LICENSES].find((f) => fs.existsSync(f));
  if (license) fs.copyFileSync(license, path.join(dest, 'LICENSE'));
  else warn('llama.cpp LICENSE not found; add it before distributing (MIT requires the notice)');
  const meta = path.join(src, 'meta.json');
  if (fs.existsSync(meta)) fs.copyFileSync(meta, path.join(dest, 'meta.json'));
  const files = [...copied].sort();
  included.push(`llama.cpp from ${src.replace(HOME, '~')}: ${files.join(', ')}${license ? ', LICENSE' : ''}`);
  note(`llama.cpp: ${files.length} files from ${src.replace(HOME, '~')}`);
}

/** True if `target` carries a valid signature from our team (or any valid one when unsigned build). */
function signedByUs(target) {
  if (!run('/usr/bin/codesign', ['--verify', '--strict', target], { allowFail: true, quiet: true }).ok) return false;
  const info = run('/usr/bin/codesign', ['-dvv', target], { allowFail: true, quiet: true }).out;
  return TEAM ? info.includes(`TeamIdentifier=${TEAM}`) && info.includes('flags=0x10000(runtime)') : true;
}

/** Re-signs a nested program with our identity, keeping its own entitlements. */
function resignPreserving(target) {
  run('/usr/bin/codesign', ['--force', '--sign', IDENTITY, '--options', 'runtime', '--timestamp', '--preserve-metadata=entitlements,requirements,flags', target]);
}

function copyDriverPiece(from, to, label) {
  if (!fs.existsSync(from)) {
    warn(`${label} not found at ${path.relative(ROOT, from)} (build it with npm run build:driver); skipping`);
    return;
  }
  ditto(from, to);
  if (SIGN && !signedByUs(to)) {
    note(`${label}: not signed by ${TEAM}; re-signing with its entitlements preserved`);
    resignPreserving(to);
  }
  included.push(label);
}

async function afterPack(context) {
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const contents = path.join(appPath, 'Contents');
  const resources = path.join(contents, 'Resources');
  // A custom, unpacked electronDist copies only Electron.app on macOS.
  // Its sibling notices must travel inside the signed bundle, too.
  const electronDist = path.join(ROOT, 'node_modules', 'electron', 'dist');
  fs.copyFileSync(path.join(electronDist, 'LICENSE'), path.join(resources, 'LICENSE.electron.txt'));
  fs.copyFileSync(path.join(electronDist, 'LICENSES.chromium.html'), path.join(resources, 'LICENSES.chromium.html'));
  for (const file of ['LICENSE', 'ATTRIBUTION.md', 'THIRD_PARTY_NOTICES.md']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(resources, file));
  }
  step(`Adding native pieces to ${path.relative(ROOT, appPath)}`);

  // sherpa-onnx (speech): JS wrapper + the darwin-arm64 binaries it loads.
  const modules = path.join(resources, 'app', 'node_modules');
  for (const name of ['sherpa-onnx-node', 'sherpa-onnx-darwin-arm64']) {
    const from = path.join(ROOT, 'node_modules', name);
    if (fs.existsSync(from)) {
      fs.cpSync(fs.realpathSync(from), path.join(modules, name), { recursive: true, dereference: true });
      included.push(`node_modules/${name}`);
    } else warn(`node_modules/${name} missing; speech recognition won't load`);
  }

  // WaywardDriver: login item app + its launchd plist, and the bridge next to the main binary.
  copyDriverPiece(path.join(DRIVER, 'build', 'WaywardDriver.app'), path.join(contents, 'Library', 'LoginItems', 'WaywardDriver.app'), 'WaywardDriver.app');
  const plist = [path.join(DRIVER, 'Resources', 'com.wayward.driver.plist'), path.join(DRIVER, 'build', 'com.wayward.driver.plist')].find((f) => fs.existsSync(f));
  if (plist) {
    fs.mkdirSync(path.join(contents, 'Library', 'LaunchAgents'), { recursive: true });
    fs.copyFileSync(plist, path.join(contents, 'Library', 'LaunchAgents', 'com.wayward.driver.plist'));
    included.push('LaunchAgents/com.wayward.driver.plist');
  } else warn('com.wayward.driver.plist not found; the driver cannot be registered with launchd');
  copyDriverPiece(path.join(DRIVER, 'build', 'wayward-bridge'), path.join(contents, 'MacOS', 'wayward-bridge'), 'wayward-bridge');

  copyLlama(path.join(resources, 'llama'));

  // Self-update: electron-updater reads its cache folder name from here (the feed is set in code).
  fs.writeFileSync(path.join(resources, 'app-update.yml'), appUpdateYml());
  included.push('Resources/app-update.yml');

  for (const [name, from] of [
    ['voice', path.join(ROOT, 'packages', 'voice', 'resources')],
    ['profiles', path.join(ROOT, 'profiles')],
  ]) {
    if (fs.existsSync(from) && fs.readdirSync(from).length) {
      fs.cpSync(from, path.join(resources, name), { recursive: true, dereference: true });
      included.push(`Resources/${name}`);
    } else warn(`${path.relative(ROOT, from)} missing or empty; skipping Resources/${name}`);
  }
}

// ---------------------------------------------------------------------------
// 3. electron-builder

function electronVersion() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
}

/** node_modules/electron/dist arrives lazily (on first `electron` run); fetch it if this checkout has none yet. */
function ensureElectronDist() {
  const electronDir = path.join(ROOT, 'node_modules', 'electron');
  const pathFile = path.join(electronDir, 'path.txt');
  const exe = fs.existsSync(pathFile) ? path.join(electronDir, 'dist', fs.readFileSync(pathFile, 'utf8').trim()) : null;
  if (exe && fs.existsSync(exe)) return;
  step(`Fetching Electron ${electronVersion()} (node_modules/electron/dist is missing)`);
  execFileSync(process.execPath, [path.join(electronDir, 'install.js')], { stdio: 'inherit' });
}

async function pack() {
  ensureElectronDist();
  // electron-builder skips all signing in pull-request CI builds (GITHUB_BASE_REF set).
  // An ad-hoc signature uses no secrets, so keep it there too.
  if (!SIGN) process.env.CSC_FOR_PULL_REQUEST ??= 'true';
  step(`Packaging with electron-builder (Electron ${electronVersion()}, ${SIGN ? `signing as ${IDENTITY}` : 'ad-hoc signed'})`);
  /** @type {import('electron-builder').Configuration} */
  const config = {
    appId: 'com.wayward.app',
    productName: 'Wayward',
    copyright: `Copyright © ${new Date().getFullYear()} Wayward contributors. Original credits in ATTRIBUTION.md.`,
    electronVersion: electronVersion(),
    electronDist: path.join(ROOT, 'node_modules', 'electron', 'dist'),
    directories: { output: RELEASE, buildResources: BUILD },
    // Core and the voice child are bundled; the only runtime modules (sherpa-onnx) are
    // copied in afterPack. Keep electron-builder from collecting workspace deps.
    files: ['package.json', 'dist/**/*', '!**/node_modules/**'],
    asar: false,
    npmRebuild: false,
    nodeGypRebuild: false,
    buildDependenciesFromSource: false,
    electronLanguages: ['en'],
    afterPack,
    mac: {
      target: [{ target: 'dir', arch: ['arm64'] }],
      category: 'public.app-category.productivity',
      icon: path.join(BUILD, 'icon.icns'),
      minimumSystemVersion: '14.0',
      darkModeSupport: true,
      hardenedRuntime: true,
      gatekeeperAssess: false,
      entitlements: path.join(BUILD, 'entitlements.mac.plist'),
      entitlementsInherit: path.join(BUILD, 'entitlements.mac.inherit.plist'),
      // "-" is an ad-hoc signature: without one the bundle keeps Electron's linker-only
      // signature, which no longer matches the renamed app, and macOS reports it as damaged.
      identity: SIGN ? IDENTITY.replace(/^Developer ID Application:\s*/, '') : '-',
      notarize: false,
      signIgnore: [
        // Already signed with their own entitlements (checked in afterPack).
        '/Contents/Library/LoginItems/WaywardDriver\\.app',
        '/Contents/MacOS/wayward-bridge$',
        // Data, not code: keep signatures off non-Mach-O files.
        '/Contents/Resources/(voice|profiles)/',
        '/Contents/Resources/app/dist/.*\\.(png|html|css|js|cjs|json)$',
        '/Contents/Resources/llama/(LICENSE|meta\\.json)$',
        '/Contents/Resources/app-update\\.yml$',
      ],
      extendInfo: {
        LSUIElement: true,
        NSMicrophoneUsageDescription: 'Wayward listens only while you hold the talk shortcut, and the audio never leaves this Mac.',
        NSHumanReadableCopyright: 'Wayward runs locally. Parakeet (CC-BY-4.0), Qwen (Apache-2.0), llama.cpp (MIT), sherpa-onnx (Apache-2.0).',
      },
    },
  };
  await build({ projectDir: STAGE, targets: Platform.MAC.createTarget('dir', Arch.arm64), config, publish: 'never' });
  const appPath = path.join(RELEASE, 'mac-arm64', 'Wayward.app');
  if (!fs.existsSync(appPath)) throw new Error(`expected ${appPath} after packaging`);
  return appPath;
}

// ---------------------------------------------------------------------------
// 4. Verification, notarization, zip

function verify(appPath) {
  step('Verifying');
  const report = {};
  report.codesign = run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { allowFail: true });
  if (SIGN) {
    run('/usr/bin/codesign', ['-dv', '--verbose=2', appPath], { allowFail: true });
    const nested = [
      'Contents/Library/LoginItems/WaywardDriver.app',
      'Contents/MacOS/wayward-bridge',
      'Contents/Resources/llama/llama-server',
      'Contents/Resources/app/node_modules/sherpa-onnx-darwin-arm64/sherpa-onnx.node',
    ];
    for (const rel of nested) {
      const target = path.join(appPath, rel);
      if (!fs.existsSync(target)) continue;
      const ok = run('/usr/bin/codesign', ['--verify', '--strict', target], { allowFail: true, quiet: true }).ok;
      const ent = run('/usr/bin/codesign', ['-d', '--entitlements', ':-', target], { allowFail: true, quiet: true }).out;
      const keys = [...ent.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1].replace('com.apple.security.', ''));
      note(`${ok ? 'ok ' : 'BAD'} ${rel}${keys.length ? `  [${keys.join(', ')}]` : ''}`);
      if (!ok) warn(`${rel} failed codesign --verify`);
    }
    report.spctl = run('/usr/sbin/spctl', ['-a', '-vv', '-t', 'exec', appPath], { allowFail: true });
    if (!report.spctl.ok) note(notaryAuth() ? 'Gatekeeper rejected the app (not notarized yet).' : 'Gatekeeper rejection is expected until the app is notarized (set APPLE_KEYCHAIN_PROFILE or APPLE_API_KEY*).');
  }
  const llama = path.join(appPath, 'Contents', 'Resources', 'llama', 'llama-server');
  if (fs.existsSync(llama)) {
    const r = spawnSync(llama, ['--version'], { encoding: 'utf8', timeout: 20_000 });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
    report.llama = { ok: r.status === 0, out };
    note(`llama-server --version (exit ${r.status}):\n    ${out.split('\n').join('\n    ')}`);
    if (r.status !== 0) warn('bundled llama-server failed to run');
  }
  return report;
}

/** notarytool credentials: an App Store Connect API key or an Apple ID with an app-specific password (CI), or a keychain profile (local). */
function notaryAuth() {
  const { APPLE_API_KEY: key, APPLE_API_KEY_ID: keyId, APPLE_API_ISSUER: issuer, APPLE_KEYCHAIN_PROFILE: profile } = process.env;
  const { APPLE_ID: appleId, APPLE_APP_SPECIFIC_PASSWORD: appPassword, APPLE_TEAM_ID: teamId } = process.env;
  if (key && keyId && issuer) return { label: `API key ${keyId}`, args: ['--key', key, '--key-id', keyId, '--issuer', issuer] };
  if (appleId && appPassword && teamId) return { label: `Apple ID (team ${teamId})`, args: ['--apple-id', appleId, '--password', appPassword, '--team-id', teamId] };
  if (profile) return { label: `keychain profile ${profile}`, args: ['--keychain-profile', profile] };
  return null;
}

function notarize(appPath) {
  const auth = notaryAuth();
  if (!auth || !SIGN) return false;
  step(`Notarizing with ${auth.label}`);
  const zip = path.join(RELEASE, 'Wayward-notarize.zip');
  fs.rmSync(zip, { force: true });
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, zip]);
  const submitted = spawnSync('/usr/bin/xcrun', ['notarytool', 'submit', zip, ...auth.args, '--wait', '--output-format', 'json'], { encoding: 'utf8' });
  fs.rmSync(zip, { force: true });
  if (submitted.stderr?.trim()) note(submitted.stderr.trim().split('\n').join('\n  '));
  let result = null;
  try {
    result = JSON.parse(submitted.stdout);
    note(`submission ${result.id}: ${result.status}`);
  } catch {
    note(submitted.stdout ?? '');
  }
  if (result?.status !== 'Accepted') {
    if (result?.id) run('/usr/bin/xcrun', ['notarytool', 'log', result.id, ...auth.args], { allowFail: true });
    throw new Error(`notarization failed (status ${result?.status ?? 'unknown'})`);
  }
  run('/usr/bin/xcrun', ['stapler', 'staple', appPath]);
  run('/usr/sbin/spctl', ['-a', '-vv', '-t', 'exec', appPath], { allowFail: true });
  return true;
}

function zip(appPath, version) {
  if (process.env.WAYWARD_SKIP_ZIP === '1') return null;
  step('Zipping');
  const out = path.join(RELEASE, `Wayward-${version}-arm64.zip`);
  fs.rmSync(out, { force: true });
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, out]);
  note(`${path.relative(ROOT, out)} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
  // The update feed entry for exactly this zip (electron-updater checks the sha512).
  const feed = writeLatestMacYml(out, version);
  note(`${path.relative(ROOT, feed)}`);
  return out;
}

function size(dir) {
  const r = spawnSync('/usr/bin/du', ['-sh', dir], { encoding: 'utf8' });
  return r.stdout.split('\t')[0];
}

async function main() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Wayward.app builds on Apple Silicon macOS only');
  const started = Date.now();
  const version = await stage();
  const appPath = await pack();
  const report = verify(appPath);
  const notarized = notarize(appPath);
  const zipped = zip(appPath, version);

  step('Done');
  note(`app: ${appPath} (${size(appPath)})`);
  if (zipped) note(`zip: ${zipped}`);
  note(`signed: ${SIGN ? IDENTITY : 'ad-hoc'}${report.codesign?.ok ? ' (verified)' : ' (VERIFY FAILED)'}; notarized: ${notarized ? 'yes' : 'no'}`);
  note(`included: ${included.join('; ')}`);
  if (warnings.length) note(`warnings:\n    - ${warnings.join('\n    - ')}`);
  note(`took ${((Date.now() - started) / 1000).toFixed(0)} s`);
  if (!report.codesign?.ok) process.exit(1);
}

main().catch((error) => {
  process.stderr.write(`\n\x1b[31mbuild:app failed\x1b[0m ${error?.stack ?? error}\n`);
  process.exit(1);
});
