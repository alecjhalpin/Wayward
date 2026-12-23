/**
 * Modified for Wayward. Renders the icon set with Electron's offscreen renderer.
 *
 *   apps/desktop/assets/tray-*Template.png (+ @2x)   menu bar template images
 *   apps/desktop/assets/icon.png                      1024 px app icon
 *   build/icon.icns                                   via iconutil on macOS
 *   build/icon.ico                                    Windows multi-resolution icon
 *
 * Run: npx electron scripts/render-icons.mjs
 * (Outputs are checked in; rerun only when the mark changes.)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { app, BrowserWindow } from 'electron';
import { decodePng, writeIco } from './build-app-windows.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'apps', 'desktop', 'assets');
const BUILD = path.join(ROOT, 'build');

// Use the supplied transparent crops. The fine light edge stays visible
// on dark taskbars. The white profile is negative space in monochrome trays.
const emblem = path.join(BUILD, 'wayward-emblem-dark.png');
const logo = path.join(BUILD, 'wayward-logo.png');
function embeddedImage(file, width, height) {
  return `<image href="data:image/png;base64,${fs.readFileSync(file).toString('base64')}" width="${width}" height="${height}"/>`;
}
const image = embeddedImage(emblem, 32, 32);

function mark(id, transform, extraCuts = '') {
  return `<defs><mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="18" height="18">
    <rect width="18" height="18" fill="#fff"/>${extraCuts}
  </mask></defs><g mask="url(#${id})"><g transform="${transform}">${trayShape}</g></g>`;
}

const trayShape = `<defs><filter id="template"><feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  -0.21 -0.72 -0.07 1 0"/></filter></defs><g filter="url(#template)">${image}</g>`;

function svg(w, h, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;
}

// Tray: 18×18 pt canvas, black on transparent (template).
const S = 18;
/** The 32-unit mark box at (x, y), `size` wide. */
const markAt = (x, y, size) => `translate(${x} ${y}) scale(${size / 32})`;

function trayIdle() {
  return svg(S, S, mark('m', markAt(0, 0, 18)));
}

/** Always listening, nothing addressed to Wayward yet: the idle mark with a dot under it (the microphone is open). */
function trayAmbient() {
  const cut = `<circle cx="15.2" cy="15.2" r="3.2" fill="#000"/>`;
  return svg(S, S, `${mark('m', markAt(0, 0, 18), cut)}<circle cx="15.2" cy="15.2" r="2"/>`);
}

function trayListening() {
  // Filled disc with the silhouette knocked out: unmistakably "on".
  return svg(
    S,
    S,
    `<defs><mask id="k" maskUnits="userSpaceOnUse" x="0" y="0" width="${S}" height="${S}"><rect width="${S}" height="${S}" fill="#fff"/><g transform="${markAt(2.7, 2.9, 12.6)}" fill="#000">${trayShape}</g></mask></defs>
     <circle cx="9" cy="9" r="8.8" fill="#000" mask="url(#k)"/>`,
  );
}

function trayPaused() {
  return svg(S, S, `${mark('m', markAt(0, 1.6, 14))}<rect x="13.4" y="11.4" width="1.7" height="5.8" rx="0.6"/><rect x="16.1" y="11.4" width="1.7" height="5.8" rx="0.6"/>`);
}

function trayAttention() {
  const cut = `<circle cx="14.8" cy="3.4" r="3.9" fill="#000"/>`;
  return svg(S, S, `${mark('m', markAt(0.2, 0.8, 17), cut)}<circle cx="14.8" cy="3.4" r="2.6"/>`);
}

function trayWorking(i) {
  const a = (i / 8) * Math.PI * 2 - Math.PI / 2;
  const x = 9 + Math.cos(a) * 7.6;
  const y = 9 + Math.sin(a) * 7.6;
  const cut = `<circle cx="${x}" cy="${y}" r="2.7" fill="#000"/>`;
  return svg(S, S, `${mark('m', markAt(2.3, 2.3, 13.4), cut)}<circle cx="${x}" cy="${y}" r="1.65"/>`);
}

function appIcon() {
  return svg(1024, 1024, embeddedImage(emblem, 1024, 1024));
}

let win = null;

async function render(svgText, width, height, file) {
  if (!win) {
    win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 1100,
      transparent: true,
      frame: false,
      useContentSize: true,
      webPreferences: { offscreen: true },
    });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}svg{display:block}</style></head><body></body></html>'));
  }
  const markup = svgText.replace(/width="[\d.]+" height="[\d.]+"/, `width="${width}" height="${height}"`);
  await win.webContents.executeJavaScript(`document.body.innerHTML = ${JSON.stringify(markup)}; new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  await new Promise((r) => setTimeout(r, 60));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
  const resized = image.getSize().width === width ? image : image.resize({ width, height, quality: 'best' });
  fs.writeFileSync(file, resized.toPNG());
}

app.disableHardwareAcceleration();
app.dock?.hide();
app.whenReady().then(main).catch((error) => {
  console.error(error);
  app.exit(1);
});

async function main() {
  fs.mkdirSync(ASSETS, { recursive: true });
  fs.mkdirSync(BUILD, { recursive: true });
  const { width, height } = decodePng(fs.readFileSync(emblem));
  if (width !== height) throw new Error('The transparent emblem must be square.');
  const tray = {
    'tray-idle': trayIdle(),
    'tray-ambient': trayAmbient(),
    'tray-listening': trayListening(),
    'tray-paused': trayPaused(),
    'tray-attention': trayAttention(),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`tray-working-${i}`, trayWorking(i)])),
  };
  for (const [name, text] of Object.entries(tray)) {
    await render(text, S, S, path.join(ASSETS, `${name}Template.png`));
    await render(text, S * 2, S * 2, path.join(ASSETS, `${name}Template@2x.png`));
  }
  const icon = appIcon();
  await render(icon, 1024, 1024, path.join(ASSETS, 'icon.png'));
  fs.writeFileSync(path.join(BUILD, 'icon.svg'), icon);

  await render(svg(32, 32, image), 256, 256, path.join(ASSETS, 'mark.png'));
  fs.copyFileSync(path.join(ASSETS, 'icon.png'), path.join(BUILD, 'icon.png'));
  writeIco(path.join(BUILD, 'icon.png'), path.join(BUILD, 'icon.ico'));
  const website = path.join(ROOT, 'website');
  const lockup = svg(2108, 624, embeddedImage(logo, 2108, 624));
  await render(lockup, 527, 156, path.join(website, 'wayward-logo.png'));
  await render(icon, 64, 64, path.join(website, 'favicon.png'));
  if (process.platform !== 'darwin') {
    console.warn('Re-run on macOS to regenerate build/icon.icns.');
    app.exit(0);
    return;
  }
  const set = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-icon-')) + '/icon.iconset';
  fs.mkdirSync(set);
  for (const size of [16, 32, 128, 256, 512]) {
    await render(icon, size, size, path.join(set, `icon_${size}x${size}.png`));
    await render(icon, size * 2, size * 2, path.join(set, `icon_${size}x${size}@2x.png`));
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', path.join(BUILD, 'icon.icns')]);
  console.log('icons written');
  app.exit(0);
}
