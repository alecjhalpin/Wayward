// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The languages Wayward listens and answers in (Settings › Voice › Language).
 *
 * Speech recognition is chosen by language, not tier (PLAN §3.3):
 * - `en`: Parakeet TDT 0.6B v2, English only (the default, and the fastest).
 * - `eu`: Parakeet TDT 0.6B v3, 25 European languages.
 * - `asia`: Dolphin small, Chinese, Japanese, Korean, Hindi, Arabic and the
 *   other Asian languages it covers (as fast as Parakeet).
 * - `multi`: Qwen3-ASR 0.6B, for the rest (Turkish, Macedonian); ~10x slower.
 *
 * The list is ordered by how many people speak each language, so the menu
 * shows the most likely choices first.
 */

export type SpeechModelFamily = 'en' | 'eu' | 'asia' | 'multi';

export interface LanguageInfo {
  /** BCP 47 primary tag ("de", "zh", "fil"). */
  code: string;
  /** English name, as the pilot is told ("German"). */
  name: string;
  /** The name in the language itself, for the menu ("Deutsch"). */
  native: string;
  speech: SpeechModelFamily;
  /** Qwen3-ASR's name for the language, its per-stream hint when the language runs on `multi`. */
  asr?: string;
  /**
   * How "Wayward" (the default name) may come back written in this language's
   * script, so the default name still wakes it ("ウェイワード").
   */
  wayward?: string[];
}

export const LANGUAGES: readonly LanguageInfo[] = Object.freeze([
  { code: 'en', name: 'English', native: 'English', speech: 'en' },
  { code: 'zh', name: 'Chinese', native: '中文', speech: 'asia', asr: 'Chinese', wayward: ['威沃德', '韦沃德', '韋沃德', '维沃德', '威沃得'] },
  { code: 'hi', name: 'Hindi', native: 'हिन्दी', speech: 'multi', asr: 'Hindi', wayward: ['वेवर्ड', 'वेवार्ड', 'वे वर्ड'] },
  { code: 'es', name: 'Spanish', native: 'Español', speech: 'eu' },
  { code: 'fr', name: 'French', native: 'Français', speech: 'eu' },
  { code: 'ar', name: 'Arabic', native: 'العربية', speech: 'asia', asr: 'Arabic', wayward: ['وايوارد', 'ويورد', 'وي وورد'] },
  { code: 'pt', name: 'Portuguese', native: 'Português', speech: 'eu' },
  { code: 'ru', name: 'Russian', native: 'Русский', speech: 'eu', wayward: ['вейворд', 'уэйворд', 'вэйворд'] },
  { code: 'id', name: 'Indonesian', native: 'Bahasa Indonesia', speech: 'asia', asr: 'Indonesian' },
  { code: 'de', name: 'German', native: 'Deutsch', speech: 'eu' },
  { code: 'ja', name: 'Japanese', native: '日本語', speech: 'asia', asr: 'Japanese', wayward: ['ウェイワード', 'ウェイワド', 'うぇいわーど'] },
  { code: 'tr', name: 'Turkish', native: 'Türkçe', speech: 'multi', asr: 'Turkish' },
  { code: 'vi', name: 'Vietnamese', native: 'Tiếng Việt', speech: 'asia', asr: 'Vietnamese' },
  { code: 'ko', name: 'Korean', native: '한국어', speech: 'asia', asr: 'Korean', wayward: ['웨이워드', '웨이워트'] },
  { code: 'fa', name: 'Persian', native: 'فارسی', speech: 'asia', asr: 'Persian', wayward: ['ویورد', 'وی وارد'] },
  { code: 'it', name: 'Italian', native: 'Italiano', speech: 'eu' },
  { code: 'th', name: 'Thai', native: 'ไทย', speech: 'asia', asr: 'Thai', wayward: ['เวย์เวิร์ด', 'เวย์วอร์ด'] },
  { code: 'pl', name: 'Polish', native: 'Polski', speech: 'eu' },
  { code: 'uk', name: 'Ukrainian', native: 'Українська', speech: 'eu', wayward: ['вейворд', 'вейвард'] },
  { code: 'ms', name: 'Malay', native: 'Bahasa Melayu', speech: 'asia', asr: 'Malay' },
  { code: 'nl', name: 'Dutch', native: 'Nederlands', speech: 'eu' },
  { code: 'fil', name: 'Filipino', native: 'Filipino', speech: 'asia', asr: 'Filipino' },
  { code: 'yue', name: 'Cantonese', native: '粵語', speech: 'asia', asr: 'Cantonese', wayward: ['威沃德', '韋沃德'] },
  { code: 'ro', name: 'Romanian', native: 'Română', speech: 'eu' },
  { code: 'el', name: 'Greek', native: 'Ελληνικά', speech: 'eu', wayward: ['γουέιγουορντ', 'γουειγουορντ'] },
  { code: 'cs', name: 'Czech', native: 'Čeština', speech: 'eu' },
  { code: 'hu', name: 'Hungarian', native: 'Magyar', speech: 'eu' },
  { code: 'sv', name: 'Swedish', native: 'Svenska', speech: 'eu' },
  { code: 'bg', name: 'Bulgarian', native: 'Български', speech: 'eu', wayward: ['вейворд'] },
  { code: 'da', name: 'Danish', native: 'Dansk', speech: 'eu' },
  { code: 'fi', name: 'Finnish', native: 'Suomi', speech: 'eu' },
  { code: 'sk', name: 'Slovak', native: 'Slovenčina', speech: 'eu' },
  { code: 'hr', name: 'Croatian', native: 'Hrvatski', speech: 'eu' },
  { code: 'lt', name: 'Lithuanian', native: 'Lietuvių', speech: 'eu' },
  { code: 'sl', name: 'Slovenian', native: 'Slovenščina', speech: 'eu' },
  { code: 'lv', name: 'Latvian', native: 'Latviešu', speech: 'eu' },
  { code: 'et', name: 'Estonian', native: 'Eesti', speech: 'eu' },
  { code: 'mk', name: 'Macedonian', native: 'Македонски', speech: 'multi', asr: 'Macedonian', wayward: ['вейворд'] },
  { code: 'mt', name: 'Maltese', native: 'Malti', speech: 'eu' },
] satisfies LanguageInfo[]);

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

/** Aliases a system locale may use for a language Wayward lists under another code. */
const ALIASES: Record<string, string> = { tl: 'fil', in: 'id', cmn: 'zh', zsm: 'ms' };

/** The language for a code ("de", "de-AT", "zh-Hant-TW", "yue-HK"), or null when Wayward doesn't speak it. */
export function languageInfo(code: string | null | undefined): LanguageInfo | null {
  if (!code) return null;
  const lower = code.trim().replace(/_/g, '-').toLowerCase();
  if (lower.startsWith('zh-hk') || lower.startsWith('zh-mo')) return BY_CODE.get('yue') ?? null;
  const primary = lower.split('-')[0];
  return BY_CODE.get(primary) ?? BY_CODE.get(ALIASES[primary] ?? '') ?? null;
}

/**
 * The language Wayward uses: the setting when it names one, else ("auto") the
 * first of the system's preferred languages Wayward speaks, else English.
 * Hong Kong and Macau Chinese map to Cantonese, which is what people there speak.
 */
export function resolveLanguage(setting: string | null | undefined, systemLocales: readonly string[] = []): LanguageInfo {
  if (setting && setting !== 'auto') {
    const chosen = languageInfo(setting);
    if (chosen) return chosen;
  }
  for (const locale of systemLocales) {
    const found = languageInfo(locale);
    if (found) return found;
  }
  return BY_CODE.get('en')!;
}
