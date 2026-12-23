// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The app's language: Settings › Voice › Language, "Automatic" following the
 * computer's preferred languages. Main translates with it (tray, dialogs, HUD
 * text) and hands it to every window through the preload (`CH_LANGUAGE`).
 */

import { resolveLanguage } from '@wayward/protocol';
import { app, BrowserWindow, ipcMain } from 'electron';

import { directionOf, setUiLanguage, uiLanguage, type UiLanguage } from '../shared/i18n.ts';
import { CH_LANGUAGE } from '../shared/ipc.ts';
import { catalogFor } from '../shared/locales/index.ts';
import { scoped } from './log.ts';
import { push } from './windows.ts';

const log = scoped('language');

export function systemLanguages(): string[] {
  try {
    return app.getPreferredSystemLanguages();
  } catch {
    return [app.getLocale()];
  }
}

/** The UiLanguage for a Settings.language value ('auto' or a code). */
export function uiLanguageFor(setting: string | undefined, system: readonly string[] = systemLanguages()): UiLanguage {
  const lang = resolveLanguage(setting ?? 'auto', system).code;
  const messages = catalogFor(lang);
  // A language without a catalog yet shows English, left to right.
  if (!messages) return { lang: 'en', dir: 'ltr', messages: {} };
  return { lang, dir: directionOf(lang), messages };
}

/** Sets the app's language; true when it changed. Open windows get a 'language' push. */
export function applyLanguage(setting: string | undefined): boolean {
  // WAYWARD_UI_LANGUAGE pins it (screenshots, testing a translation).
  const next = uiLanguageFor(process.env.WAYWARD_UI_LANGUAGE || setting);
  if (next.lang === uiLanguage().lang) return false;
  setUiLanguage(next);
  log.info(`app language: ${next.lang}`);
  for (const win of BrowserWindow.getAllWindows()) push(win, { kind: 'language', language: next });
  return true;
}

export function installLanguageIpc(): void {
  ipcMain.on(CH_LANGUAGE, (event) => {
    event.returnValue = uiLanguage();
  });
}
