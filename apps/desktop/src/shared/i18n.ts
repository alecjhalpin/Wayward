// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The app's own words in the user's language (PLAN, implementation status,
 * "App language").
 *
 * Gettext style: the English text is the key, so code reads as it shows and
 * a missing translation falls back to English. Placeholders are `{0}`, `{1}`.
 *
 *   t('Open Settings')                        → "Einstellungen öffnen"
 *   t('Wayward {0} is ready to install', v)    → "Wayward 0.2.0 ist bereit …"
 *   tn(n, '{0} step', '{0} steps')            → picks the form, then fills {0}
 *
 * One setting drives it: Settings › Voice › Language ("Automatic" = the
 * computer's language). Main picks the catalog (`catalogFor`) and hands it to
 * every window through the preload, so renderers carry no catalogs of their own.
 */

export type Messages = Readonly<Record<string, string>>;

export interface UiLanguage {
  /** BCP 47 primary tag of the language shown ("de", "zh"). */
  lang: string;
  dir: 'ltr' | 'rtl';
  messages: Messages;
}

const RTL = new Set(['ar', 'fa', 'he', 'ur']);

let current: UiLanguage = { lang: 'en', dir: 'ltr', messages: {} };

export function uiLanguage(): UiLanguage {
  return current;
}

export function setUiLanguage(next: UiLanguage | null | undefined): void {
  current = next && typeof next.lang === 'string' ? { lang: next.lang, dir: next.dir === 'rtl' ? 'rtl' : 'ltr', messages: next.messages ?? {} } : { lang: 'en', dir: 'ltr', messages: {} };
}

export function directionOf(lang: string): 'ltr' | 'rtl' {
  return RTL.has(lang) ? 'rtl' : 'ltr';
}

function fill(text: string, args: readonly unknown[]): string {
  if (!args.length) return text;
  return text.replace(/\{(\d+)\}/g, (whole, i: string) => {
    const value = args[Number(i)];
    return value === undefined ? whole : String(value);
  });
}

/** `source` in the user's language, with `{0}`… filled from `args`. */
export function t(source: string, ...args: unknown[]): string {
  const text = current.messages[source];
  return fill(text || source, args);
}

/**
 * A count: `one` when n is 1, else `other`; both are keys. A language with
 * more forms (Russian, Polish, Arabic) translates `other` in the form that
 * reads best for most numbers.
 */
export function tn(n: number, one: string, other: string, ...args: unknown[]): string {
  return t(n === 1 ? one : other, n, ...args);
}

/** A language's name in the app's language ("Deutsch" → "German" in English, "德语" in Chinese). */
export function languageName(code: string, fallback: string): string {
  try {
    return new Intl.DisplayNames([current.lang], { type: 'language' }).of(code) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Marks a string for translation where it is defined, translated later with `t(text)`. */
export function m(source: string): string {
  return source;
}
