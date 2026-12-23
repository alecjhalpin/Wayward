// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/** Typed access to the preload's `window.wayward`, plus small DOM helpers. */

import { setUiLanguage, t, uiLanguage, type UiLanguage } from '../../shared/i18n.ts';
import type { WaywardBridge } from '../../shared/ipc.ts';

declare global {
  interface Window {
    wayward: WaywardBridge;
  }
}

export const wayward: WaywardBridge = window.wayward;

// CSS keys off this: Windows has no vibrancy behind the translucent surfaces (base.css).
document.documentElement.classList.add(`platform-${wayward?.platform ?? 'darwin'}`);

// ── Language ────────────────────────────────────────────────────────────────

const TRANSLATED_ATTRS = ['aria-label', 'title', 'placeholder', 'alt'] as const;
const sourceText = new WeakMap<Node, string>();
const languageListeners = new Set<() => void>();

/** Translates the page's own (HTML) text: text nodes and labels, keyed by their English. */
export function translateDom(root: ParentNode = document): void {
  if (root === document) document.title = translateKept(document, document.title);
  const walker = document.createTreeWalker(root as Node, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const raw = node.nodeValue ?? '';
    const trimmed = (sourceText.get(node) ?? raw).trim();
    if (!trimmed || !/\p{L}/u.test(trimmed)) continue;
    if (!sourceText.has(node)) sourceText.set(node, trimmed);
    const translated = t(trimmed);
    node.nodeValue = raw.replace(raw.trim() || trimmed, translated);
  }
  for (const el of (root as ParentNode).querySelectorAll<HTMLElement>(TRANSLATED_ATTRS.map((a) => `[${a}]`).join(','))) {
    for (const attr of TRANSLATED_ATTRS) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      const key = `data-i18n-${attr}`;
      const source = el.getAttribute(key) ?? value;
      if (!el.hasAttribute(key)) el.setAttribute(key, source);
      el.setAttribute(attr, t(source));
    }
  }
}

const titleSource = new WeakMap<Document, string>();
function translateKept(doc: Document, value: string): string {
  const source = titleSource.get(doc) ?? value;
  titleSource.set(doc, source);
  return t(source);
}

function applyLanguage(language: UiLanguage | undefined): void {
  setUiLanguage(language);
  const { lang, dir } = uiLanguage();
  document.documentElement.lang = lang;
  document.documentElement.dir = dir;
}

/** Runs `render` now that the language is set, and again whenever it changes. */
export function onLanguage(render: () => void): void {
  languageListeners.add(render);
}

applyLanguage(wayward?.language);
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => translateDom());
else translateDom();
wayward?.on((push) => {
  if (push.kind !== 'language') return;
  applyLanguage(push.language);
  translateDom();
  for (const render of languageListeners) render();
});

/** Close-window shortcut: ⌘W on macOS, Ctrl+W on Windows. */
export function isCloseShortcut(e: KeyboardEvent): boolean {
  return e.key === 'w' && (wayward?.platform === 'win32' ? e.ctrlKey : e.metaKey);
}

export function $(selector: string, root: ParentNode = document): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
}

type Attrs = Record<string, string | number | boolean | null | undefined | ((e: Event) => void)>;
type Child = Node | string | null | undefined | false;

/** Tiny element builder: h('div.row', { onclick }, 'text', child). */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K | `${K}.${string}` | `${K}#${string}`, attrs?: Attrs | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const [base, ...rest] = tag.split(/(?=[.#])/);
  const el = document.createElement(base as K);
  for (const part of rest) {
    if (part.startsWith('.')) el.classList.add(part.slice(1));
    else if (part.startsWith('#')) el.id = part.slice(1);
  }
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (typeof value === 'function') {
        el.addEventListener(key.replace(/^on/, ''), value as EventListener);
      } else if (key === 'class') {
        el.className = `${el.className} ${String(value)}`.trim();
      } else if (key === 'html') {
        el.innerHTML = String(value);
      } else if (value === true) {
        el.setAttribute(key, '');
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Announce to VoiceOver through a live region. */
export function announce(region: HTMLElement, text: string): void {
  // Clearing first makes repeated identical messages announce again.
  region.textContent = '';
  window.setTimeout(() => {
    region.textContent = text;
  }, 30);
}
