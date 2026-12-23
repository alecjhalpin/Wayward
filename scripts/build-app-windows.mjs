// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Builds Wayward for Windows 11 x64: a per-user NSIS installer and a portable zip.
 * Runs on Windows only (CI: .github/workflows/windows.yml, job `app`).
 *
 *   npm run build:app:win
 *
 * Output (release/):
 *   Wayward-Setup-<version>-x64.exe   one-click, per-user installer: %LOCALAPPDATA%\Programs\Wayward, no admin
 *   latest.yml                       the self-update feed entry for that installer (version, sha512, size)
 *   Wayward-<version>-win-x64.zip     the same app, unpacked (portable; doesn't update itself)
 *   win-unpacked/                    the app folder both are made from
 *
 * Layout inside the app (asar off, as on macOS; see build-app.mjs):
 *   Wayward.exe
 *   resources/app/{package.json,dist/…,node_modules/sherpa-onnx-*}
 *   resources/driver/wayward-driver.exe       core spawns it (no bridge on Windows)
 *   resources/llama/llama-server.exe + DLLs  the pinned llama.cpp release build (Vulkan)
 *   resources/voice, resources/profiles
 *
 * Environment:
 *   WAYWARD_LLAMA_DIR   folder holding llama-server.exe and its DLLs (an extracted
 *                      llama-bNNNN-bin-win-vulkan-x64.zip). Unset: the app is built
 *                      without a bundled llama.cpp, with a warning.
 *   WAYWARD_SKIP_ZIP=1  build the installer only.
 *
 * Not signed yet: there is no Authenticode certificate, so SmartScreen warns
 * ("Windows protected your PC" → More info → Run anyway) and Defender may look
 * harder at the unsigned PEs. See docs/research/windows-port.md §2.4.
 *
 * Self-update: resources\app-update.yml goes into the app, and latest.yml is written
 * next to the installer. An installed Wayward downloads the newer installer named in
 * latest.yml, checks its sha512, and runs it silently over itself
 * (apps/desktop/src/main/updater.ts). Without a certificate there is no publisher
 * check, so the feed and the installer must come from the same GitHub release.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { appUpdateYml, writeLatestWindowsYml } from './update-feed.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'apps', 'desktop');
const DIST = path.join(APP_DIR, 'dist');
const STAGE = path.join(APP_DIR, 'out', 'stage-win');
const WIN_BUILD = path.join(APP_DIR, 'out', 'win-build');
const BUILD = path.join(ROOT, 'build');
const RELEASE = path.join(ROOT, 'release');
const DRIVER_DIR = path.join(ROOT, 'native', 'driver-windows');
const DRIVER_EXE = path.join(DRIVER_DIR, 'target', 'release', 'wayward-driver.exe');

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

// ---------------------------------------------------------------------------
// Icon: build/icon.png (1024 px) → a multi-size .ico, without dependencies.
// Sizes under 256 px are 32-bit DIBs (what every Windows tool, NSIS included,
// reads); 256 px is a PNG, as Windows' own icons do.

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

/** Decodes an 8-bit, non-interlaced RGB or RGBA PNG into RGBA pixels. */
export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG');
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      colorType = data[9];
      const interlace = data[12];
      if (depth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) throw new Error(`unsupported PNG (depth ${depth}, colour type ${colorType}, interlace ${interlace})`);
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const px = Buffer.alloc(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      out[x] = v & 0xff;
    }
  }
  if (bpp === 4) return { width, height, rgba: px };
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < px.length; i += 3, j += 4) {
    rgba[j] = px[i];
    rgba[j + 1] = px[i + 1];
    rgba[j + 2] = px[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

/** Box-filter downscale (premultiplied, so edges don't darken). */
export function downscale(img, size) {
  const out = Buffer.alloc(size * size * 4);
  const fx = img.width / size;
  const fy = img.height / size;
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y * fy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * fy));
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * fx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * img.width + sx) * 4;
          const al = img.rgba[i + 3];
          r += img.rgba[i] * al;
          g += img.rgba[i + 1] * al;
          b += img.rgba[i + 2] * al;
          a += al;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * size + x) * 4;
      if (a > 0) {
        out[o] = Math.round(r / a);
        out[o + 1] = Math.round(g / a);
        out[o + 2] = Math.round(b / a);
      }
      out[o + 3] = Math.round(a / n);
    }
  }
  return { width: size, height: size, rgba: out };
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

export function encodePng(img) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8; // depth
  ihdr[9] = 6; // RGBA
  const stride = img.width * 4;
  const raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) img.rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]);
}

/** A 32-bit BGRA DIB as an .ico entry: bottom-up, height doubled, with an AND mask. */
function dibEntry(img) {
  const { width: w, height: h, rgba } = img;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(w, 4);
  header.writeInt32LE(h * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * w + x) * 4;
      const d = ((h - 1 - y) * w + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  }
  const maskStride = Math.ceil(w / 32) * 4;
  const mask = Buffer.alloc(maskStride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (rgba[(y * w + x) * 4 + 3] === 0) mask[(h - 1 - y) * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, pixels, mask]);
}

/** Packs square images into an .ico (PNG for 256 px, DIB below). */
export function packIco(images) {
  const entries = images.map((img) => ({ size: img.width, data: img.width >= 256 ? encodePng(img) : dibEntry(img) }));
  const dir = Buffer.alloc(6 + 16 * entries.length);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2); // icon
  dir.writeUInt16LE(entries.length, 4);
  let offset = dir.length;
  entries.forEach((e, i) => {
    const o = 6 + 16 * i;
    dir[o] = e.size >= 256 ? 0 : e.size;
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir.writeUInt16LE(1, o + 4); // planes
    dir.writeUInt16LE(32, o + 6); // bits per pixel
    dir.writeUInt32LE(e.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.data.length;
  });
  return Buffer.concat([dir, ...entries.map((e) => e.data)]);
}

/** build/icon.png → `out`. */
export function writeIco(pngPath, out) {
  const src = decodePng(fs.readFileSync(pngPath));
  const ico = packIco(ICO_SIZES.map((s) => downscale(src, s)));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, ico);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Bundles and staging (as build-app.mjs)

async function stage() {
  const { buildDesktop } = await import('./build-desktop.mjs');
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
    description: 'Wayward: a local, voice-driven desktop agent',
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
      if (rel === 'resources' || rel.startsWith(`resources${path.sep}`)) return false; // dev links
      return !src.endsWith('.map');
    },
  });
  note(`staged ${path.relative(ROOT, STAGE)} (version ${pkg.version})`);
  return pkg.version;
}

// ---------------------------------------------------------------------------
// 2. Native pieces

function ensureDriver() {
  if (fs.existsSync(DRIVER_EXE)) {
    note(`driver: ${path.relative(ROOT, DRIVER_EXE)}`);
    return;
  }
  step('Building wayward-driver.exe (cargo build --release)');
  const r = spawnSync('cargo', ['build', '--release'], { cwd: DRIVER_DIR, stdio: 'inherit' });
  if (r.status !== 0 || !fs.existsSync(DRIVER_EXE)) throw new Error(`cargo build --release failed in ${path.relative(ROOT, DRIVER_DIR)} (${r.error?.message ?? `exit ${r.status}`})`);
}

function llamaSourceDir() {
  const dir = process.env.WAYWARD_LLAMA_DIR;
  if (!dir) return null;
  if (!fs.existsSync(path.join(dir, 'llama-server.exe'))) throw new Error(`WAYWARD_LLAMA_DIR=${dir} has no llama-server.exe`);
  return dir;
}

/**
 * llama-server.exe and every DLL beside it: ggml loads its backends (CPU
 * variants, Vulkan) at run time by file name, so import tables don't list them.
 */
function copyLlama(dest) {
  const src = llamaSourceDir();
  if (!src) {
    warn('WAYWARD_LLAMA_DIR is not set: building without llama.cpp (core will find no bundled llama-server.exe)');
    return;
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const files = fs.readdirSync(src).filter((f) => f === 'llama-server.exe' || /\.dll$/i.test(f));
  for (const f of files) fs.copyFileSync(path.join(src, f), path.join(dest, f));
  const licenses = fs.readdirSync(src).filter((f) => /^LICENSE/i.test(f));
  for (const f of licenses) fs.copyFileSync(path.join(src, f), path.join(dest, f));
  if (!licenses.length) warn('llama.cpp LICENSE not found in WAYWARD_LLAMA_DIR; add it before distributing (MIT requires the notice)');
  for (const meta of ['meta.json', 'VERSION.txt']) {
    if (fs.existsSync(path.join(src, meta))) fs.copyFileSync(path.join(src, meta), path.join(dest, meta));
  }
  included.push(`llama.cpp from ${src}: ${files.length} files${licenses.length ? ` + ${licenses.join(', ')}` : ''}`);
  note(`llama.cpp: ${files.join(', ')}`);
}

// Deploy the Microsoft redistributable CRT beside each native executable.
// Windows searches the executable's own directory even on a fresh PC.
function bundleRuntime(resources) {
  const finder = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const roots = [process.env.VCToolsRedistDir];
  if (fs.existsSync(finder)) {
    const vs = spawnSync(finder, ['-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8'], { encoding: 'utf8' });
    for (const install of (vs.stdout ?? '').trim().split(/\r?\n/).filter(Boolean)) {
      const base = path.join(install, 'VC', 'Redist', 'MSVC');
      if (!fs.existsSync(base)) continue;
      for (const v of fs.readdirSync(base).filter((v) => /^14\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
        roots.push(path.join(base, v));
      }
    }
  }
  const files = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];
  for (const root of roots.filter(Boolean)) {
    const x64 = path.join(root, 'x64');
    if (!fs.existsSync(x64)) continue;
    for (const name of fs.readdirSync(x64).filter((s) => /^Microsoft\.VC\d+\.CRT$/i.test(s))) {
      const dir = path.join(x64, name);
      if (!files.every((f) => fs.existsSync(path.join(dir, f)))) continue;
      for (const sub of ['driver', 'llama']) {
        const target = path.join(resources, sub);
        if (!fs.existsSync(target)) continue;
        for (const file of files) fs.copyFileSync(path.join(dir, file), path.join(target, file));
      }
      included.push('Microsoft Visual C++ x64 runtime ' + name);
      return;
    }
  }
  throw new Error('Install the Visual Studio C++ x64 redistributable build tools or set VCToolsRedistDir to their VC/Redist/MSVC/<version> folder.');
}

async function afterPack(context) {
  const resources = path.join(context.appOutDir, 'resources');
  for (const file of ['LICENSE', 'ATTRIBUTION.md', 'THIRD_PARTY_NOTICES.md']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(resources, file));
  }
  step(`Adding native pieces to ${path.relative(ROOT, context.appOutDir)}`);

  // sherpa-onnx (speech): JS wrapper + the win32-x64 binaries it loads.
  const modules = path.join(resources, 'app', 'node_modules');
  for (const name of ['sherpa-onnx-node', 'sherpa-onnx-win-x64']) {
    const from = path.join(ROOT, 'node_modules', name);
    if (fs.existsSync(from)) {
      fs.cpSync(fs.realpathSync(from), path.join(modules, name), { recursive: true, dereference: true });
      included.push(`node_modules/${name}`);
    } else warn(`node_modules/${name} missing; speech recognition won't load`);
  }

  // WaywardDriver for Windows: core spawns resources/driver/wayward-driver.exe.
  fs.mkdirSync(path.join(resources, 'driver'), { recursive: true });
  fs.copyFileSync(DRIVER_EXE, path.join(resources, 'driver', 'wayward-driver.exe'));
  included.push('resources/driver/wayward-driver.exe');

  copyLlama(path.join(resources, 'llama'));
  bundleRuntime(resources);

  // electron-updater reads its cache folder name here (the feed itself is set in code).
  fs.writeFileSync(path.join(resources, 'app-update.yml'), appUpdateYml());
  included.push('resources/app-update.yml');

  for (const [name, from] of [
    ['voice', path.join(ROOT, 'packages', 'voice', 'resources')],
    ['profiles', path.join(ROOT, 'profiles')],
  ]) {
    if (fs.existsSync(from) && fs.readdirSync(from).length) {
      fs.cpSync(from, path.join(resources, name), { recursive: true, dereference: true });
      included.push(`resources/${name}`);
    } else warn(`${path.relative(ROOT, from)} missing or empty; skipping resources/${name}`);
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
  const r = spawnSync(process.execPath, [path.join(electronDir, 'install.js')], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('electron install.js failed');
}

async function pack(version) {
  ensureElectronDist();
  const { default: builder } = await import('electron-builder');
  const { build, Platform, Arch } = builder;

  let icon = path.join(BUILD, 'icon.png');
  try {
    icon = writeIco(icon, path.join(WIN_BUILD, 'icon.ico'));
    note(`icon: ${path.relative(ROOT, icon)} (${ICO_SIZES.join(', ')} px)`);
  } catch (error) {
    warn(`could not make icon.ico (${error.message}); electron-builder converts build/icon.png instead`);
  }

  const targets = [{ target: 'nsis', arch: ['x64'] }];
  if (process.env.WAYWARD_SKIP_ZIP !== '1') targets.push({ target: 'zip', arch: ['x64'] });
  step(`Packaging with electron-builder (Electron ${electronVersion()}, unsigned)`);
  /** @type {import('electron-builder').Configuration} */
  const config = {
    appId: 'com.wayward.app',
    productName: 'Wayward',
    copyright: `Copyright © ${new Date().getFullYear()} Wayward contributors. Original credits in ATTRIBUTION.md.`,
    electronVersion: electronVersion(),
    electronDist: path.join(ROOT, 'node_modules', 'electron', 'dist'),
    directories: { output: RELEASE, buildResources: BUILD },
    // Core and the voice child are bundled; sherpa-onnx is copied in afterPack.
    files: ['package.json', 'dist/**/*', '!**/node_modules/**'],
    asar: false,
    npmRebuild: false,
    nodeGypRebuild: false,
    buildDependenciesFromSource: false,
    electronLanguages: ['en-US'],
    afterPack,
    // The update feed (latest.yml) is written by this script after packaging, as on macOS.
    publish: null,
    win: {
      target: targets,
      icon,
      artifactName: 'Wayward-${version}-win-${arch}.${ext}',
      // rcedit still brands Wayward.exe (icon, version info); without a certificate nothing is signed.
      signAndEditExecutable: true,
      verifyUpdateCodeSignature: false,
      requestedExecutionLevel: 'asInvoker',
    },
    nsis: {
      // Per-user, no admin: %LOCALAPPDATA%\Programs\Wayward, matching "never elevated".
      oneClick: true,
      perMachine: false,
      allowElevation: false,
      runAfterFinish: true,
      createDesktopShortcut: false,
      createStartMenuShortcut: true,
      shortcutName: 'Wayward',
      deleteAppDataOnUninstall: false,
      differentialPackage: false,
      artifactName: 'Wayward-Setup-${version}-${arch}.${ext}',
      ...(icon.endsWith('.ico') ? { installerIcon: icon, uninstallerIcon: icon } : {}),
    },
  };
  await build({ projectDir: STAGE, targets: Platform.WINDOWS.createTarget(targets.map((t) => t.target), Arch.x64), config, publish: 'never' });
  const appDir = path.join(RELEASE, 'win-unpacked');
  if (!fs.existsSync(path.join(appDir, 'Wayward.exe'))) throw new Error(`expected ${path.join(appDir, 'Wayward.exe')} after packaging`);
  const installer = path.join(RELEASE, `Wayward-Setup-${version}-x64.exe`);
  const zip = path.join(RELEASE, `Wayward-${version}-win-x64.zip`);
  let feed = null;
  if (fs.existsSync(installer)) {
    // The update feed entry for exactly this installer (electron-updater checks the sha512).
    feed = writeLatestWindowsYml(installer, version);
    note(`${path.relative(ROOT, feed)}`);
  }
  return { appDir, installer: fs.existsSync(installer) ? installer : null, zip: fs.existsSync(zip) ? zip : null, feed };
}

// ---------------------------------------------------------------------------
// 4. Checks

function verify(appDir) {
  step('Verifying');
  let ok = true;
  for (const rel of ['Wayward.exe', 'resources/app/dist/main.js', 'resources/app/dist/core.js', 'resources/driver/wayward-driver.exe', 'resources/app-update.yml', 'resources/profiles', 'resources/voice', 'resources/llama/llama-server.exe']) {
    const present = fs.existsSync(path.join(appDir, rel));
    note(`${present ? 'ok     ' : 'MISSING'} ${rel}`);
    if (!present && (rel === 'Wayward.exe' || rel === 'resources/app/dist/main.js' || rel === 'resources/driver/wayward-driver.exe' || rel === 'resources/app-update.yml')) ok = false;
  }
  const llama = path.join(appDir, 'resources', 'llama', 'llama-server.exe');
  if (fs.existsSync(llama)) {
    // A runner without a GPU or vulkan-1.dll still runs it: ggml skips backends it can't load.
    const r = spawnSync(llama, ['--version'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
    note(`llama-server --version (exit ${r.status}):\n    ${out.split('\n').join('\n    ')}`);
    if (r.status !== 0) warn('bundled llama-server.exe failed to run');
  }
  return ok;
}

function mb(file) {
  return `${(fs.statSync(file).size / 1e6).toFixed(1)} MB`;
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('build:app:win runs on Windows x64 only');
  const started = Date.now();
  step('WaywardDriver for Windows');
  ensureDriver();
  const version = await stage();
  const { appDir, installer, zip, feed } = await pack(version);
  const ok = verify(appDir);

  step('Done');
  note(`app: ${appDir}`);
  if (installer) note(`installer: ${installer} (${mb(installer)})`);
  else warn('no installer was written');
  if (feed) note(`update feed: ${feed}`);
  if (zip) note(`zip: ${zip} (${mb(zip)})`);
  note('signed: no (no Authenticode certificate yet; SmartScreen will warn)');
  note(`included: ${included.join('; ')}`);
  if (warnings.length) note(`warnings:\n    - ${warnings.join('\n    - ')}`);
  note(`took ${((Date.now() - started) / 1000).toFixed(0)} s`);
  if (!ok || !installer || !feed) process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`\n\x1b[31mbuild:app:win failed\x1b[0m ${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
