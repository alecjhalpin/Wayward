#!/usr/bin/env node
// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The app's translatable text (apps/desktop/src/shared/i18n.ts):
 *
 *   node scripts/i18n.mjs              how complete each catalog is
 *   node scripts/i18n.mjs --missing de the strings German still lacks, as JSON
 *   node scripts/i18n.mjs --keys       every string, as JSON
 *
 * Strings are the first argument of t(), m() and the 2nd and 3rd of tn() in
 * apps/desktop/src, the text of the renderer HTML pages, and the provider
 * blurbs from @wayward/protocol.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'apps', 'desktop', 'src');
const require = createRequire(path.join(ROOT, 'package.json'));
const ts = require('typescript');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'locales') walk(p, out);
    } else out.push(p);
  }
  return out;
}

/** Dev-only windows and tools whose text nobody else sees. */
const SKIP = new Set(['mock-core.ts', 'snapshot.ts']);

export function extractKeys() {
  const keys = new Map();
  const add = (text, where) => {
    if (!keys.has(text)) keys.set(text, where);
  };
  for (const file of walk(SRC)) {
    const rel = path.relative(ROOT, file);
    if (file.endsWith('.ts') && !SKIP.has(path.basename(file))) {
      const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (n) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
          const name = n.expression.text;
          const args = name === 'tn' ? n.arguments.slice(1, 3) : name === 't' || name === 'm' ? n.arguments.slice(0, 1) : [];
          for (const a of args) {
            if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) add(a.text, `${rel}:${sf.getLineAndCharacterOfPosition(a.getStart(sf)).line + 1}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    } else if (file.endsWith('.html')) {
      const html = fs.readFileSync(file, 'utf8').replace(/<(script|style)[\s\S]*?<\/\1>/g, '');
      for (const match of html.matchAll(/>([^<>]*\p{L}[^<>]*)</gu)) add(decode(match[1].trim()), rel);
      for (const match of html.matchAll(/\b(?:aria-label|title|placeholder|alt)="([^"]*\p{L}[^"]*)"/gu)) add(decode(match[1]), rel);
    }
  }
  return keys;
}

function decode(text) {
  return text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
}

async function providerBlurbs() {
  const { PROVIDERS } = await import(pathToFileURL(path.join(ROOT, 'packages', 'protocol', 'src', 'index.ts')).href);
  return PROVIDERS.map((p) => p.blurb).filter(Boolean);
}

export async function allKeys() {
  const keys = extractKeys();
  for (const blurb of await providerBlurbs()) if (!keys.has(blurb)) keys.set(blurb, 'packages/protocol (provider blurb)');
  return keys;
}

async function catalogs() {
  const mod = await import(pathToFileURL(path.join(SRC, 'shared', 'locales', 'index.ts')).href);
  return Object.fromEntries(mod.TRANSLATED_LANGUAGES.map((lang) => [lang, mod.catalogFor(lang)]));
}

async function main() {
  const args = process.argv.slice(2);
  const keys = await allKeys();
  if (args[0] === '--keys') {
    process.stdout.write(`${JSON.stringify([...keys.keys()], null, 2)}\n`);
    return;
  }
  const all = await catalogs();
  if (args[0] === '--missing') {
    const lang = args[1];
    const have = all[lang] ?? {};
    const missing = [...keys.keys()].filter((k) => !have[k]);
    process.stdout.write(`${JSON.stringify(missing, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${keys.size} strings\n`);
  for (const [lang, messages] of Object.entries(all)) {
    const done = [...keys.keys()].filter((k) => messages[k]).length;
    const stale = Object.keys(messages).filter((k) => !keys.has(k)).length;
    process.stdout.write(`${lang.padEnd(4)} ${String(done).padStart(4)}/${keys.size}${stale ? `  (${stale} no longer used)` : ''}\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
