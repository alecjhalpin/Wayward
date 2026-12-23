/**
 * Renders Kelpie's icons from SVG with Electron's offscreen renderer:
 *
 *   apps/desktop/assets/tray-*Template.png (+ @2x)   menu bar template images
 *   apps/desktop/assets/icon.png                      1024 px app icon
 *   build/icon.icns                                   via iconutil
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'apps', 'desktop', 'assets');
const BUILD = path.join(ROOT, 'build');

// Same geometry as apps/desktop/src/renderer/shared/mark.ts (viewBox 0 0 32 32):
// "Speak", a speech bubble with a dog's two pricked ears and three voice bars cut out.
const EAR_L = 'M6.2 14.4 L7.6 1.9 C7.7 1.1 8.6 0.8 9.1 1.4 L15 11.2 Z';
const EAR_R = 'M25.8 14.4 L24.4 1.9 C24.3 1.1 23.4 0.8 22.9 1.4 L17 11.2 Z';
const BUBBLE = 'M11.6 11 H20.4 C24.8 11 28 14.2 28 18.4 C28 22.6 24.8 25.8 20.4 25.8 H13 L7.8 29.8 C7.2 30.2 6.5 29.8 6.6 29.1 L7.3 25 C5.1 23.6 4 21.2 4 18.4 C4 14.2 7.2 11 11.6 11 Z';
const SILHOUETTE = `<path d="${EAR_L}"/><path d="${EAR_R}"/><path d="${BUBBLE}"/>`;
const BARS = `<rect x="10.9" y="16.2" width="2.6" height="4.4" rx="1.3" fill="#000"/><rect x="14.7" y="14.4" width="2.6" height="8" rx="1.3" fill="#000"/><rect x="18.5" y="16.2" width="2.6" height="4.4" rx="1.3" fill="#000"/>`;

/** The mark as a masked group (bars cut out, plus any extra cuts in canvas units), placed with a transform. */
function mark(id, transform, fill = '#000', extraCuts = '') {
  return `<defs><mask id="${id}" maskUnits="userSpaceOnUse" x="-100" y="-100" width="1300" height="1300"><rect x="-100" y="-100" width="1300" height="1300" fill="#fff"/><g transform="${transform}">${BARS}</g>${extraCuts}</mask></defs>
  <g mask="url(#${id})"><g transform="${transform}" fill="${fill}">${SILHOUETTE}</g></g>`;
}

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

/** Always listening, nothing addressed to Kelpie yet: the idle mark with a dot under it (the microphone is open). */
function trayAmbient() {
  const cut = `<circle cx="15.2" cy="15.2" r="3.2" fill="#000"/>`;
  return svg(S, S, `${mark('m', markAt(0, 0, 18), '#000', cut)}<circle cx="15.2" cy="15.2" r="2"/>`);
}

function trayListening() {
  // Filled disc with the silhouette knocked out: unmistakably "on".
  return svg(
    S,
    S,
    `<defs><mask id="k" maskUnits="userSpaceOnUse" x="0" y="0" width="${S}" height="${S}"><rect width="${S}" height="${S}" fill="#fff"/><g transform="${markAt(2.7, 2.9, 12.6)}" fill="#000">${SILHOUETTE}</g></mask></defs>
     <circle cx="9" cy="9" r="8.8" fill="#000" mask="url(#k)"/>`,
  );
}

function trayPaused() {
  return svg(S, S, `${mark('m', markAt(0, 1.6, 14))}<rect x="13.4" y="11.4" width="1.7" height="5.8" rx="0.6"/><rect x="16.1" y="11.4" width="1.7" height="5.8" rx="0.6"/>`);
}

function trayAttention() {
  const cut = `<circle cx="14.8" cy="3.4" r="3.9" fill="#000"/>`;
  return svg(S, S, `${mark('m', markAt(0.2, 0.8, 17), '#000', cut)}<circle cx="14.8" cy="3.4" r="2.6"/>`);
}

function trayWorking(i) {
  const a = (i / 8) * Math.PI * 2 - Math.PI / 2;
  const x = 9 + Math.cos(a) * 7.6;
  const y = 9 + Math.sin(a) * 7.6;
  const cut = `<circle cx="${x}" cy="${y}" r="2.7" fill="#000"/>`;
  return svg(S, S, `${mark('m', markAt(2.3, 2.3, 13.4), '#000', cut)}<circle cx="${x}" cy="${y}" r="1.65"/>`);
}

function appIcon() {
  const N = 1024;
  // macOS icon grid: 824 body, centered, continuous-corner radius ≈ 185.
  const body = `M 285 100 H 739 C 840 100 924 184 924 285 V 739 C 924 840 840 924 739 924 H 285 C 184 924 100 840 100 739 V 285 C 100 184 184 100 285 100 Z`;
  // The mark's 32-unit box is 610 px (about 74% of the body), its visible shape centred.
  const t = `translate(207 217) scale(${610 / 32})`;
  return svg(
    N,
    N,
    `<defs>
      <linearGradient id="bg" x1="0" y1="0" x2="0.2" y2="1">
        <stop offset="0" stop-color="#ee7634"/>
        <stop offset="1" stop-color="#e0601f"/>
      </linearGradient>
      <radialGradient id="glow" cx="0.3" cy="0.1" r="0.8">
        <stop offset="0" stop-color="#fff" stop-opacity="0.2"/>
        <stop offset="0.6" stop-color="#fff" stop-opacity="0"/>
      </radialGradient>
      <filter id="sh" x="-20%" y="-20%" width="140%" height="150%">
        <feDropShadow dx="0" dy="12" stdDeviation="16" flood-color="#7a2a05" flood-opacity="0.3"/>
      </filter>
      <filter id="outer" x="-10%" y="-10%" width="120%" height="125%">
        <feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="#000" flood-opacity="0.28"/>
      </filter>
      <clipPath id="clip"><path d="${body}"/></clipPath>
    </defs>
    <g filter="url(#outer)"><path d="${body}" fill="url(#bg)"/></g>
    <g clip-path="url(#clip)">
      <path d="${body}" fill="url(#glow)"/>
      <path d="${body}" fill="none" stroke="#fff" stroke-opacity="0.18" stroke-width="5"/>
    </g>
    <g filter="url(#sh)">${mark('f', t, '#fff8f0')}</g>`,
  );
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

  const set = fs.mkdtempSync(path.join(os.tmpdir(), 'kelpie-icon-')) + '/icon.iconset';
  fs.mkdirSync(set);
  for (const size of [16, 32, 128, 256, 512]) {
    await render(icon, size, size, path.join(set, `icon_${size}x${size}.png`));
    await render(icon, size * 2, size * 2, path.join(set, `icon_${size}x${size}@2x.png`));
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', path.join(BUILD, 'icon.icns')]);
  fs.copyFileSync(path.join(ASSETS, 'icon.png'), path.join(BUILD, 'icon.png'));
  console.log('icons written');
  app.exit(0);
}
