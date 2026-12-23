// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Settings: every field of core's Settings, the app's own preferences, and
 * Permissions: what Wayward needs from the OS and whether its parts are
 * running, led by the first thing that's wrong (shared/problems.ts).
 */

import './settings.css';

import type { Settings, TierId } from '@wayward/protocol';
import { LANGUAGES, PROVIDERS, providerById, resolveLanguage, validKeyRef, type ProviderPreset } from '@wayward/protocol';

import { formatCombo } from '../../shared/hotkeys.ts';
import { languageName, m, t, tn } from '../../shared/i18n.ts';
import type { AppState } from '../../shared/ipc.ts';
import { isWindows, osSettingsName, thisComputer } from '../../shared/platform.ts';
import { TIER_ORDER, TIERS, tiersUpTo } from '../../shared/ipc.ts';
import { $, h, isCloseShortcut, wayward, onLanguage } from '../shared/bridge.ts';
import { denyList, hotkeyField, pill, segmented, toggle } from '../shared/controls.ts';
import { markSvg } from '../shared/mark.ts';
import { voiceOverShortcutNotice } from '../shared/voiceover.ts';
import { firstProblem, type Problem } from '../../shared/problems.ts';
import { AUTONOMY_OPTIONS, AUTONOMY_ROWS, coreStatusText, driverStatus, grantStatus, micStatus, modelTone, ROLE_NAMES, updateStatus } from '../shared/status.ts';

interface Section {
  id: string;
  title: string;
  icon: string;
  build: () => { el: HTMLElement; update: (s: AppState) => void };
}

const side = $('#side');
const content = $('#content');
let state: AppState | null = null;
let current: { id: string; update: (s: AppState) => void } | null = null;

const ICONS = {
  general: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.3"/><path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6"/></svg>',
  shortcuts: '<svg viewBox="0 0 16 16"><rect x="1.8" y="4" width="12.4" height="8.4" rx="1.8"/><path d="M4.5 6.6h.01M7 6.6h.01M9.5 6.6h.01M12 6.6h.01M5 9.6h6"/></svg>',
  privacy: '<svg viewBox="0 0 16 16"><path d="M8 1.8 13.2 3.8v3.8c0 3.2-2.2 5.6-5.2 6.7-3-1.1-5.2-3.5-5.2-6.7V3.8Z"/><path d="m5.8 8 1.6 1.6L10.4 6.4"/></svg>',
  models: '<svg viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1.5"/><path d="M6 1.8V4M10 1.8V4M6 12v2.2M10 12v2.2M1.8 6H4M1.8 10H4M12 6h2.2M12 10h2.2"/></svg>',
  voice: '<svg viewBox="0 0 16 16"><rect x="5.6" y="1.8" width="4.8" height="8" rx="2.4"/><path d="M3.2 7.6a4.8 4.8 0 0 0 9.6 0M8 12.4v1.8"/></svg>',
  permissions: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2"/><path d="m5.4 8.1 1.8 1.8 3.5-3.7"/></svg>',
};

function set(patch: Partial<Settings>): void {
  wayward.send({ type: 'settings.set', patch });
}

function group(title: string, ...children: (HTMLElement | null)[]): HTMLElement[] {
  return [h('h2.group', null, title), h('div.box', null, ...children)];
}

// ── General ─────────────────────────────────────────────────────────────────

/** What each autonomy level does, row by row (the classifier's rules, in words). */
function autonomyTable(): HTMLElement {
  const cell = (text: string) => h('td', { class: text === t('Goes ahead') ? 'go' : text === t('Never') ? 'never' : 'asks' }, text);
  return h(
    'table.compare',
    null,
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('When Wayward is about to…')), ...AUTONOMY_OPTIONS().map((o) => h('th', { scope: 'col' }, o.label)))),
    h('tbody', null, ...AUTONOMY_ROWS().map((r) => h('tr', null, h('th', { scope: 'row' }, r.what), cell(r.ask), cell(r.auto), cell(r.full)))),
  );
}

function general(): { el: HTMLElement; update: (s: AppState) => void } {
  const s = state!;
  const autonomy = segmented({
    label: t('How much Wayward does on its own'),
    value: s.settings.autonomy,
    cards: true,
    options: AUTONOMY_OPTIONS().map((o) => ({ ...o })),
    onChange: (v) => set({ autonomy: v }),
  });
  const speed = segmented({
    label: t('Speed'),
    hint: t('Deliberate looks twice before acting. Fast batches steps together.'),
    value: s.settings.speed,
    options: [
      { value: 'deliberate', label: t('Deliberate') },
      { value: 'balanced', label: t('Balanced') },
      { value: 'fast', label: t('Fast') },
    ],
    onChange: (v) => set({ speed: v }),
  });
  const cursor = toggle({ label: t('Show Wayward’s cursor'), hint: t('Wayward’s own pointer glides to what it’s about to click. It never moves yours.'), checked: s.settings.showAgentCursor, onChange: (on) => set({ showAgentCursor: on }) });
  const screen = toggle({
    label: t('Show the model the screen every step'),
    hint: t('Sends a screenshot of the front window with every step, not only when Wayward asks to look. Needs a model that reads images, and makes each step slower.'),
    checked: s.settings.alwaysSendScreen === true,
    onChange: (on) => set({ alwaysSendScreen: on }),
  });
  const login = toggle({ label: t('Open at login'), checked: s.openAtLogin, onChange: (on) => wayward.send({ type: 'login.set', on }) });
  const autoUpdate = toggle({
    label: t('Check for updates automatically'),
    hint: t('Asks GitHub for new releases when Wayward starts and every few hours. Nothing about you or {0} is sent. Updates download in the background and install when Wayward restarts; with this off, Wayward checks only when you ask.', thisComputer()),
    checked: s.prefs.autoUpdate,
    onChange: (on) => wayward.send({ type: 'prefs.set', patch: { autoUpdate: on } }),
  });
  const updateRow = h('div.row.status-row');
  const drawUpdate = (st: AppState): void => {
    const u = st.update;
    const info = updateStatus(u);
    const btn = (text: string, onclick: () => void, disabled = false) => h('button.btn', { type: 'button', onclick, ...(disabled ? { disabled: 'true' } : {}) }, text);
    const actions: HTMLElement[] = [];
    if (u.version && (u.state === 'downloading' || u.state === 'ready')) actions.push(btn(t('What’s New'), () => wayward.send({ type: 'update.notes' })));
    if (u.state === 'ready') actions.push(btn(u.installQueued ? t('Cancel Restart') : t('Restart to Update'), () => wayward.send({ type: 'update.install' })));
    else if (u.state !== 'unsupported') actions.push(btn(t('Check Now'), () => wayward.send({ type: 'update.check' }), u.state === 'checking' || u.state === 'downloading'));
    updateRow.replaceChildren(
      h('div.row-text', null, h('div.label', null, t('Wayward {0}', st.version)), h('div.hint', { role: 'status' }, info.detail)),
      h('div.actions', null, ...actions, pill(info.text, info.tone)),
    );
  };
  const el = h(
    'div',
    null,
    h('h1.title', null, t('General')),
    h('p.lede', null, t('Wayward works in your apps the way you would, on {0} only.', thisComputer())),
    h('div.box.pad', null, autonomy.el),
    autonomyTable(),
    ...group(t('While Wayward works'), speed.el, cursor.el, screen.el),
    ...group(t('Startup and updates'), login.el, autoUpdate.el, updateRow),
  );
  return {
    el,
    update: (st) => {
      autonomy.set(st.settings.autonomy);
      speed.set(st.settings.speed);
      cursor.set(st.settings.showAgentCursor);
      screen.set(st.settings.alwaysSendScreen === true);
      login.set(st.openAtLogin);
      autoUpdate.set(st.prefs.autoUpdate);
      drawUpdate(st);
    },
  };
}

// ── Voice ───────────────────────────────────────────────────────────────────

function voice(): { el: HTMLElement; update: (s: AppState) => void } {
  const s = state!;
  const listen = toggle({
    label: t('Always listening'),
    hint: t('The microphone stays on and Wayward answers to its name. Speech is transcribed on {0} and never saved; anything not addressed to Wayward is dropped.', thisComputer()),
    checked: s.settings.alwaysListening,
    onChange: (on) => set({ alwaysListening: on }),
  });
  const wakeInput = h('input.input', { type: 'text', value: s.settings.wakeWord, maxlength: '32', spellcheck: 'false', autocomplete: 'off', 'aria-label': t('Name Wayward answers to') }) as HTMLInputElement;
  const commitWake = (): void => {
    const v = wakeInput.value.trim();
    if (v && v !== state!.settings.wakeWord) set({ wakeWord: v });
    else wakeInput.value = state!.settings.wakeWord;
  };
  wakeInput.addEventListener('change', commitWake);
  wakeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') wakeInput.blur();
    if (e.key === 'Escape') {
      wakeInput.value = state!.settings.wakeWord;
      wakeInput.blur();
    }
  });
  const wakeHintText = (n: string): string => t('Start with it: “{0}, open Safari” or “Hey {1} … ”. Pause when you’re done; there’s no button to press. A short, distinctive name works best.', n, n);
  const wakeHint = h('div.hint', null, wakeHintText(s.settings.wakeWord));
  const wake = h('div.row', null, h('div.row-text', null, h('div.label', null, t('Name')), wakeHint), wakeInput);
  const match = toggle({
    label: t('Only my voice'),
    hint: t('Wayward learns your voice from the commands you give it by name or shortcut. In a conversation it then ignores other people talking nearby; anyone can still say its name or “stop”. Your voiceprint stays on this computer; turning this off forgets it.'),
    checked: s.settings.voiceMatch !== false,
    onChange: (on) => set({ voiceMatch: on }),
  });
  const langSel = h('select.input', { id: 'language', 'aria-label': t('Language') }) as HTMLSelectElement;
  const langHint = h('div.hint');
  const fillLanguages = (): void => {
    // The system's language, as Automatic picks it (the same list core gets from Electron).
    const autoName = resolveLanguage('auto', navigator.languages).native;
    langSel.replaceChildren(
      h('option', { value: 'auto' }, t('Automatic ({0})', autoName)),
      ...LANGUAGES.map((l) => h('option', { value: l.code }, l.native === languageName(l.code, l.name) ? l.native : `${l.native} — ${languageName(l.code, l.name)}`)),
    );
  };
  fillLanguages();
  langSel.value = s.settings.language ?? 'auto';
  langSel.addEventListener('change', () => set({ language: langSel.value }));
  const languageHint = (st: AppState): string => {
    const lang = resolveLanguage(st.settings.language === 'auto' ? st.status?.language : st.settings.language);
    if (st.status?.voiceDownloading) return t('Downloading the speech model for {0}. Wayward listens in English until it’s ready.', languageName(lang.code, lang.name));
    const model =
      lang.speech === 'en'
        ? t('English')
        : lang.speech === 'eu'
          ? t('European (25 languages, 490 MB download)')
          : lang.speech === 'asia'
            ? t('Asian languages (190 MB download)')
            : t('multilingual (880 MB download, a little slower)');
    return t('Say commands, “stop” and “yes” in {0}; Wayward answers in it too. Speech model: {1}.', languageName(lang.code, lang.name), model);
  };
  langHint.textContent = languageHint(s);
  const language = h('div.row', null, h('div.row-text', null, h('div.label', null, t('Language')), langHint), langSel);
  const speak = toggle({ label: t('Speak results'), hint: t('Read the summary aloud with the system voice when a task ends.'), checked: s.settings.speakResults, onChange: (on) => set({ speakResults: on }) });
  const talkKey = h('kbd');
  const talk = h(
    'div.row',
    null,
    h('div.row-text', null, h('div.label', null, t('Talk shortcut')), h('div.hint', null, t('Talk without saying the name. A pause sends; press again to send right away.'))),
    h('div.actions', null, talkKey, h('button.btn', { type: 'button', 'aria-label': t('Change the talk shortcut'), onclick: () => navigate('shortcuts') }, t('Change…'))),
  );
  const el = h(
    'div',
    null,
    h('h1.title', null, t('Voice')),
    h('p.lede', null, t('Talk to Wayward by name or with a shortcut. Everything you say is understood on {0}.', thisComputer())),
    ...group(t('Listening'), language, listen.el, wake, match.el),
    ...group(t('Talking'), talk, speak.el),
  );
  return {
    el,
    update: (st) => {
      listen.set(st.settings.alwaysListening);
      match.set(st.settings.voiceMatch !== false);
      if (document.activeElement !== wakeInput) wakeInput.value = st.settings.wakeWord;
      wakeHint.textContent = wakeHintText(st.settings.wakeWord);
      if (document.activeElement !== langSel) langSel.value = st.settings.language ?? 'auto';
      langHint.textContent = languageHint(st);
      speak.set(st.settings.speakResults);
      talkKey.textContent = formatCombo(st.settings.pushToTalk);
    },
  };
}

// ── Shortcuts ───────────────────────────────────────────────────────────────

function shortcuts(): { el: HTMLElement; update: (s: AppState) => void } {
  const s = state!;
  const others = (except: string) => () => {
    const st = state!;
    const all: Record<string, string> = { ptt: st.settings.pushToTalk, stop: st.settings.stopHotkey, approve: st.settings.approveHotkey, entry: st.prefs.entryHotkey };
    return Object.entries(all)
      .filter(([k]) => k !== except)
      .map(([, v]) => v);
  };
  const ptt = hotkeyField({ label: t('Talk to Wayward'), hint: t('Talk without saying the name. A pause sends; press again to send right away.'), value: s.settings.pushToTalk, onChange: (v) => set({ pushToTalk: v }), conflictsWith: others('ptt') });
  const entry = hotkeyField({ label: t('Type a task'), hint: t('Opens a box at the top of the screen.'), value: s.prefs.entryHotkey, onChange: (v) => wayward.send({ type: 'prefs.set', patch: { entryHotkey: v } }), conflictsWith: others('entry') });
  const stop = hotkeyField({ label: t('Stop'), hint: t('Works even while another app holds secure input. Active only during tasks.'), value: s.settings.stopHotkey, onChange: (v) => set({ stopHotkey: v }), conflictsWith: others('stop') });
  const approve = hotkeyField({ label: t('Approve'), hint: t('Only active while a confirmation card is showing. Plain Return never approves.'), value: s.settings.approveHotkey, onChange: (v) => set({ approveHotkey: v }), conflictsWith: others('approve') });
  const errs = h('div');
  const el = h(
    'div',
    null,
    h('h1.title', null, t('Shortcuts')),
    h('p.lede', null, isWindows() ? t('Global shortcuts work from any app. Each needs Ctrl (or the Windows key), so it can’t fire while you type.') : t('Global shortcuts work from any app. macOS doesn’t allow shortcuts that use only Option or Shift, so each needs ⌃ or ⌘.')),
    errs,
    ...group(t('Voice and text'), ptt.el, entry.el),
    ...group(t('While Wayward works'), stop.el, approve.el),
  );
  return {
    el,
    update: (st) => {
      ptt.set(st.settings.pushToTalk);
      entry.set(st.prefs.entryHotkey);
      stop.set(st.settings.stopHotkey);
      approve.set(st.settings.approveHotkey);
      const vo = voiceOverShortcutNotice(st);
      errs.replaceChildren(
        ...(vo ? [vo] : []),
        ...(st.hotkeyErrors.filter((e) => e === 'entry').length
          ? [h('div.box', null, h('div.row', null, h('div.row-text', null, h('div.label', null, t('{0} is taken by another app', formatCombo(st.prefs.entryHotkey))), h('div.hint', null, t('Pick a different shortcut for typing a task.'))), pill(t('Conflict'), 'warn')))]
          : []),
      );
    },
  };
}

// ── Safety & Privacy ────────────────────────────────────────────────────────

function schemeEditor(value: string[], onChange: (v: string[]) => void): { el: HTMLElement; set: (v: string[]) => void } {
  let list = [...value];
  const chips = h('div.chips', { role: 'list', 'aria-label': t('Extra URL schemes') });
  const input = h('input.input', { type: 'text', placeholder: t('e.g. slack'), 'aria-label': t('Add a URL scheme'), spellcheck: 'false' }) as HTMLInputElement;
  const draw = () => {
    chips.replaceChildren(
      ...['http', 'https', 'mailto'].map((s) => h('span.chip', { role: 'listitem', title: t('Always allowed') }, `${s}:`, h('span', { style: 'width:6px' }))),
      ...list.map((s) =>
        h(
          'span.chip',
          { role: 'listitem' },
          `${s}:`,
          h('button', {
            type: 'button',
            'aria-label': t('Remove {0}', s),
            onclick: () => {
              list = list.filter((x) => x !== s);
              draw();
              onChange(list);
            },
            html: '&times;',
          }),
        ),
      ),
      input,
    );
  };
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ',') return;
    e.preventDefault();
    const v = input.value.trim().toLowerCase().replace(/:.*$/, '');
    if (/^[a-z][a-z0-9+.-]{0,40}$/.test(v) && !['http', 'https', 'mailto', 'javascript', 'file', 'data'].includes(v) && !list.includes(v)) {
      list = [...list, v];
      onChange(list);
    }
    input.value = '';
    draw();
    input.focus();
  });
  draw();
  return {
    el: h('div.field', null, h('div.field-head', null, h('div.field-label', null, t('Links Wayward may open')), h('div.hint', null, t('Wayward refuses other link types, like app-specific URL schemes, unless you add them here.'))), chips),
    set: (v) => {
      if (document.activeElement === input) return;
      list = [...v];
      draw();
    },
  };
}

function privacy(): { el: HTMLElement; update: (s: AppState) => void } {
  const s = state!;
  const deny = denyList({ value: s.settings.denyApps, onChange: (ids) => set({ denyApps: ids }) });
  const schemes = schemeEditor(s.settings.allowedUrlSchemes, (v) => set({ allowedUrlSchemes: v }));
  const memory = toggle({ label: t('Remember how I work'), hint: t('People, folders and preferences, stored on {0} with local embeddings.', thisComputer()), checked: s.settings.memoryEnabled, onChange: (on) => set({ memoryEnabled: on }) });
  const days = h('input.input.num', { type: 'number', min: '1', max: '365', step: '1', id: 'audit-days', 'aria-describedby': 'audit-hint' }) as HTMLInputElement;
  days.value = String(s.settings.auditRetentionDays);
  days.addEventListener('change', () => {
    const n = Math.max(1, Math.min(365, Math.round(Number(days.value) || 30)));
    days.value = String(n);
    set({ auditRetentionDays: n });
  });
  const audit = h('div.row', null, h('div.row-text', null, h('label', { for: 'audit-days' }, t('Keep the activity log for')), h('div.hint', { id: 'audit-hint' }, t('Encrypted on {0}. It never contains passwords or screenshots.', thisComputer()))), h('div', { style: 'display:flex;align-items:center;gap:8px' }, days, h('span.hint', { style: 'margin:0' }, 'days')));
  const el = h(
    'div',
    null,
    h('h1.title', null, t('Safety & Privacy')),
    h('p.lede', null, t('Nothing leaves {0} unless you connect a cloud model or a model on another computer. Wayward’s safety checks are rules, not model guesses.', thisComputer())),
    h('h2.group', null, t('Always off limits')),
    h(
      'div.box',
      null,
      h(
        'div.floor',
        null,
        h('span', { html: ICONS.privacy }),
        h('div', null, isWindows() ? t('Password managers and Credential Manager, password fields, UAC and sign-in prompts, Windows Security, and Wayward’s own files. Wayward refuses these even if asked, and so does WaywardDriver.') : t('Password managers and Keychain, password fields, macOS security and privacy prompts, Login Items, and Wayward’s own files. Wayward refuses these even if asked, and so does WaywardDriver.')),
      ),
    ),
    h('h2.group', null, t('Apps Wayward won’t touch')),
    h('div.box', null, deny.el),
    ...group(t('Links and memory'), schemes.el, memory.el, audit),
  );
  return {
    el,
    update: (st) => {
      deny.set(st.settings.denyApps);
      schemes.set(st.settings.allowedUrlSchemes);
      memory.set(st.settings.memoryEnabled);
      if (document.activeElement !== days) days.value = String(st.settings.auditRetentionDays);
    },
  };
}

// ── Models ──────────────────────────────────────────────────────────────────

function models(): { el: HTMLElement; update: (s: AppState) => void } {
  const tierBox = h('div.box');
  const modelBox = h('div.box');
  const tierSel = h('select.input', { id: 'tier', 'aria-label': t('Profile') }) as HTMLSelectElement;
  let tierFor: TierId | null = null;
  const fillTiers = (best: TierId): void => {
    if (tierFor === best) return;
    tierFor = best;
    const ok = new Set(tiersUpTo(best));
    tierSel.replaceChildren(
      h('option', { value: '' }, t('Automatic: {0}, the best for {1}', TIERS[best].name, thisComputer())),
      ...TIER_ORDER.map((tier) =>
        h(
          'option',
          ok.has(tier) ? { value: tier } : { value: tier, disabled: 'true' },
          !ok.has(tier)
            ? t('{0}: needs {1}', TIERS[tier].name, t(TIERS[tier].ram))
            : tier === best
              ? t('{0}: {1} download', TIERS[tier].name, t(TIERS[tier].download))
              : t('{0}: {1} download, lighter', TIERS[tier].name, t(TIERS[tier].download)),
        ),
      ),
    );
  };
  tierSel.addEventListener('change', () => set({ tierOverride: (tierSel.value || null) as TierId | null }));

  const endpoint = endpointSection();

  const calib = h('div.hint');
  const el = h(
    'div',
    null,
    h('h1.title', null, t('Models')),
    h('p.lede', null, t('Wayward picks models that fit {0}’s memory and leaves room for your apps.', thisComputer())),
    h('h2.group', null, isWindows() ? t('This PC') : t('This Mac')),
    tierBox,
    h('div.box', { style: 'margin-top:10px' }, h('div.row', null, h('div.row-text', null, h('label', { for: 'tier' }, t('Profile')), h('div.hint', null, t('Automatic picks the most capable profile {0} runs well. A lighter one leaves more memory for your other apps and answers a little less cleverly. If its model isn’t on {1} yet, it downloads when you pick it.', thisComputer(), thisComputer()))), tierSel)),
    h('h2.group', null, t('Models')),
    modelBox,
    h('div.button-row', null, h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'models.prepare' }) }, t('Download & Prepare')), h('button.btn', { type: 'button', onclick: () => { calib.textContent = t('Measuring… about 20 seconds.'); wayward.send({ type: 'calibrate' }); } }, t('Run Speed Test')), calib),
    h('h2.group', null, t('Cloud models and other computers')),
    endpoint.el,
  );
  return {
    el,
    update: (st) => {
      const tier = st.status?.tier ?? st.detectedTier;
      const f = TIERS[tier];
      tierBox.replaceChildren(
        h('div.tier-head', null, h('b', null, `${f.name}`), h('span', null, t('{0} GB · {1}', st.memGB, st.chip))),
        h(
          'dl.tier-card',
          null,
          h('dt', null, t('Wayward may use')),
          h('dd', null, t(f.budget)),
          h('dt', null, t('Pilot')),
          h('dd', null, t(f.pilot)),
          h('dt', null, t('Grounder')),
          h('dd', null, t(f.grounder)),
          h('dt', null, t('Context')),
          h('dd', null, t(f.context)),
          h('dt', null, t('Download')),
          h('dd', null, t(f.download)),
        ),
      );
      endpoint.update(st);
      fillTiers(st.detectedTier);
      if (document.activeElement !== tierSel) tierSel.value = st.settings.tierOverride ?? '';
      const list = st.status?.models ?? [];
      modelBox.replaceChildren(
        ...(list.length
          ? list.map((m) => {
              const tone = modelTone(m.state);
              const prog = st.modelProgress[m.role];
              return h('div.models-row', null, h('div', null, h('div.name', null, m.name), h('div.role', null, (ROLE_NAMES[m.role] ? t(ROLE_NAMES[m.role]!) : m.role))), pill(tone.text, tone.tone), m.detail || (prog?.detail && m.state !== 'warm') ? h('div.detail', null, m.detail ?? prog?.detail ?? '') : null);
            })
          : [h('div.row', null, h('div.row-text', null, h('div.label', null, t('No model information yet')), h('div.hint', null, t('Wayward’s engine reports its models once it’s running.'))))]),
      );
      if (st.calibration) {
        const c = st.calibration;
        calib.textContent = t('Prefill {0} tok/s · decode {1} tok/s → {2}', c.prefillTokPerSec ?? '–', c.decodeTokPerSec ?? '–', TIERS[c.tier].name);
      }
    },
  };
}

// ── Cloud models and other computers ───────────────────────────────────────

/** Key name for an endpoint that isn't a preset (the environment variable also works). */
const CUSTOM_KEY_REF = 'WAYWARD_ENDPOINT_KEY';
const CUSTOM: ProviderPreset = { id: '', name: m('Other'), blurb: m('Any OpenAI-compatible server'), url: '', keyRef: CUSTOM_KEY_REF, model: '' };

/**
 * One-click setup for a model provider (PROVIDERS) or any OpenAI-compatible
 * server: pick it, paste a key, pick a model. The key goes to Wayward.app,
 * which keeps it encrypted; this window never sees it again.
 */
function endpointSection(): { el: HTMLElement; update: (s: AppState) => void } {
  const ep = state!.settings.endpoint;
  let stored = new Set(state!.storedKeys);
  // The preset it was set up from; an endpoint set up by hand is "Other".
  let preset: ProviderPreset = providerById(ep?.provider) ?? CUSTOM;
  // An endpoint set up before presets keeps its own key name.
  const keyRefOf = (p: ProviderPreset): string => (p.id ? p.keyRef : ep && !ep.provider && validKeyRef(ep.apiKeyRef) ? ep.apiKeyRef : CUSTOM_KEY_REF);

  const onToggle = toggle({
    label: t('Use a cloud model or another computer'),
    hint: t('Connect a provider such as OpenRouter or DeepSeek, or any OpenAI-compatible server such as LM Studio. Off by default: then nothing leaves {0}.', thisComputer()),
    checked: !!ep,
    onChange: (on) => {
      body.hidden = !on;
      if (!on) set({ endpoint: null });
    },
  });

  // Provider buttons
  const buttons = new Map<string, HTMLButtonElement>();
  const grid = h('div.providers', { role: 'group', 'aria-label': t('Provider') });
  for (const p of [...PROVIDERS, CUSTOM]) {
    const b = h('button.provider', { type: 'button', 'aria-pressed': 'false', title: t(p.blurb), onclick: () => choose(p, true) }, h('span.p-name', null, p.id ? p.name : t(p.name)), h('span.p-blurb', null, t(p.blurb))) as HTMLButtonElement;
    buttons.set(p.id, b);
    grid.append(b);
  }

  const about = h('div.provider-about');
  const keyPageBtn = h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'open.keyPage', provider: preset.id }) }, t('Get a Key')) as HTMLButtonElement;
  const url = h('input.input.wide', { type: 'url', id: 'ep-url', placeholder: 'http://studio.local:1234/v1', spellcheck: 'false', value: ep?.url ?? '' }) as HTMLInputElement;
  const key = h('input.input.wide', { type: 'password', id: 'ep-key', spellcheck: 'false', autocomplete: 'off' }) as HTMLInputElement;
  const keyState = h('span.hint.key-state', { role: 'status' });
  const removeKey = h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'endpoint.key', ref: keyRefOf(preset), key: null }) }, t('Remove Key')) as HTMLButtonElement;
  const keyRow = h('div.inline', null, key, removeKey);
  const listId = 'ep-models';
  const modelList = h('datalist', { id: listId });
  const model = h('input.input.wide', { type: 'text', id: 'ep-model', list: listId, placeholder: t('Pick or type a model'), spellcheck: 'false', value: ep?.model ?? '' }) as HTMLInputElement;
  const loadBtn = h('button.btn', { type: 'button', onclick: () => void loadModels(true) }, t('List Models')) as HTMLButtonElement;
  const modelState = h('div.hint', { role: 'status' });
  const role = h('select.input', { id: 'ep-role' }, h('option', { value: 'escalation' }, t('When the local model is stuck')), h('option', { value: 'primary' }, t('For everything'))) as HTMLSelectElement;
  role.value = ep?.role ?? 'escalation';
  const vision = h('select.input', { id: 'ep-vision' }, h('option', { value: 'no' }, t('Text only')), h('option', { value: 'yes' }, t('Send screenshots too (vision model)'))) as HTMLSelectElement;
  vision.value = ep?.vision ? 'yes' : 'no';
  const privacyNote = h('div.hint.privacy-note');
  const epErr = h('div.field-error', { role: 'alert' });

  const keyLabel = h('label', { for: 'ep-key' }, t('API key'));
  const fields = h(
    'div.endpoint',
    null,
    h('span.label', null, t('Provider')),
    h('div.inline', null, about, keyPageBtn),
    h('label', { for: 'ep-url' }, t('Address')),
    url,
    keyLabel,
    h('div', null, keyRow, keyState),
    h('label', { for: 'ep-model' }, t('Model')),
    h('div', null, h('div.inline', null, model, loadBtn), modelList, modelState),
    h('label', { for: 'ep-role' }, t('Use it')),
    role,
    h('label', { for: 'ep-vision' }, t('Screens')),
    vision,
    h('span'),
    privacyNote,
    h('span'),
    epErr,
  );
  const save = h('button.btn.primary.save', { type: 'button', onclick: () => onSave() }, t('Save')) as HTMLButtonElement;
  fields.append(h('span'), save);
  const body = h('div', { hidden: !ep }, grid, fields);

  const hasKey = (): boolean => stored.has(keyRefOf(preset));
  const needsKey = (): boolean => !preset.local && !!preset.id;

  function drawKey(): void {
    const ref = keyRefOf(preset);
    const have = stored.has(ref);
    const local = preset.local === true;
    keyLabel.hidden = local;
    keyRow.parentElement!.hidden = local;
    removeKey.hidden = !have;
    key.placeholder = have ? (isWindows() ? t('Saved, encrypted for your Windows account. Paste to replace') : t('Saved in your Keychain. Paste to replace')) : needsKey() ? t('Paste your {0} key', preset.name) : t('Optional');
    keyState.textContent = have ? t('Key saved.') : '';
    keyPageBtn.hidden = !preset.keyPage;
  }

  function choose(p: ProviderPreset, fromClick: boolean): void {
    const changed = p.id !== preset.id;
    preset = p;
    for (const [id, b] of buttons) b.setAttribute('aria-pressed', String(id === p.id));
    about.replaceChildren(h('b', null, p.id ? p.name : t(p.name)), h('span.hint', null, ` ${t(p.blurb)}`));
    if (fromClick && changed) {
      url.value = p.url;
      model.value = p.model;
      key.value = '';
      modelList.replaceChildren();
      modelState.textContent = '';
      epErr.textContent = '';
    }
    url.placeholder = p.url || 'http://studio.local:1234/v1';
    drawKey();
    privacyNote.textContent = p.local || !p.id
      ? t('Wayward sends your request and what it reads on screen only to this address.')
      : t('Wayward sends your request and what it reads on screen to {0}, and screenshots too if Screens is on. {1}’s own privacy terms apply.', p.name, p.name);
    if (fromClick && changed && (hasKey() || p.local)) void loadModels(false);
    if (fromClick) (p.id && !p.local && !hasKey() ? key : model).focus();
  }

  let loadSeq = 0;
  async function loadModels(asked: boolean): Promise<void> {
    const address = url.value.trim();
    if (!/^https?:\/\/.+/i.test(address)) {
      if (asked) modelState.textContent = t('Enter the address first.');
      return;
    }
    const seq = ++loadSeq;
    loadBtn.disabled = true;
    modelState.textContent = t('Asking for models…');
    const typed = key.value.trim();
    try {
      const r = await wayward.invoke({ type: 'endpoint.models', url: address, keyRef: keyRefOf(preset), ...(typed ? { key: typed } : {}) });
      if (seq !== loadSeq) return;
      if (r.ok) {
        modelList.replaceChildren(...r.models.map((m) => h('option', { value: m })));
        modelState.textContent = tn(r.models.length, '{0} model available. Pick one from the list or type its name.', '{0} models available. Pick one from the list or type its name.');
        // A suggested model the provider doesn't offer (renamed, retired): let the user pick instead.
        if (model.value.trim() === preset.model && !r.models.includes(preset.model)) model.value = '';
      } else {
        modelState.textContent = r.error;
      }
    } catch {
      if (seq === loadSeq) modelState.textContent = t('Couldn’t ask for models. You can still type a model name.');
    } finally {
      if (seq === loadSeq) loadBtn.disabled = false;
    }
  }
  key.addEventListener('change', () => {
    if (key.value.trim()) void loadModels(false);
  });

  function onSave(): void {
    const address = url.value.trim();
    if (!/^https?:\/\/.+/i.test(address)) {
      epErr.textContent = t('Enter a full address starting with http:// or https://');
      return;
    }
    const typed = key.value.trim().replace(/^Bearer\s+/i, '');
    if (typed && /\s/.test(typed)) {
      epErr.textContent = t('That doesn’t look like an API key. Paste the whole key, without spaces.');
      return;
    }
    if (needsKey() && !typed && !hasKey()) {
      epErr.textContent = t('Paste your {0} API key.', preset.name);
      key.focus();
      return;
    }
    if (!model.value.trim()) {
      epErr.textContent = t('Pick a model, or type the name the server uses.');
      model.focus();
      return;
    }
    epErr.textContent = '';
    const ref = keyRefOf(preset);
    if (typed && !preset.local) {
      wayward.send({ type: 'endpoint.key', ref, key: typed });
      key.value = '';
    }
    const withKey = !preset.local && (typed || hasKey() || (!preset.id && ep?.apiKeyRef === ref));
    set({
      endpoint: {
        url: address,
        model: model.value.trim(),
        role: role.value as 'escalation' | 'primary',
        ...(withKey ? { apiKeyRef: ref } : {}),
        ...(preset.id ? { provider: preset.id } : {}),
        ...(vision.value === 'yes' ? { vision: true } : {}),
      },
    });
    save.textContent = t('Saved');
    window.setTimeout(() => (save.textContent = t('Save')), 1400);
  }

  choose(preset, false);
  const el = h('div.box', null, onToggle.el, body);
  return {
    el,
    update: (st) => {
      stored = new Set(st.storedKeys);
      drawKey();
    },
  };
}

// ── Permissions ─────────────────────────────────────────────────────────────

/** Do what a problem's fix says, from this window. */
function fix(p: Problem): void {
  if (p.fix.kind === 'restart-core') wayward.send({ type: 'core.restart' });
  else if (p.fix.kind === 'onboarding') wayward.send({ type: 'onboarding.open' });
  else if (p.fix.section !== 'permissions') navigate(p.fix.section);
  else if (p.id === 'screen-recording') wayward.send({ type: 'permissions.request', kind: 'screenRecording' });
  else if (p.id === 'accessibility') wayward.send({ type: 'permissions.request', kind: 'accessibility' });
  else if (p.id === 'microphone') wayward.send({ type: 'open.privacy', pane: 'microphone' });
  else if (p.id === 'driver') wayward.send({ type: 'driver.install' });
}

/** The banner's button: the fix itself, since this page is already Settings. */
function fixHere(p: Problem): string {
  if (p.fix.kind !== 'settings') return p.fixLabel;
  if (p.fix.section === 'models') return t('Open Models');
  if (p.id === 'driver') return t('Set Up');
  return t('Open {0}', osSettingsName());
}

function permissions(): { el: HTMLElement; update: (s: AppState) => void } {
  const banner = h('div.banner', { role: 'status' });
  const osBox = h('div.box');
  const parts = h('div.box');
  const copy = h(
    'button.btn',
    {
      type: 'button',
      onclick: (e: Event) => {
        wayward.send({ type: 'diagnostics.copy' });
        const b = e.currentTarget as HTMLButtonElement;
        b.textContent = t('Copied');
        window.setTimeout(() => (b.textContent = t('Copy Diagnostics')), 1400);
      },
    },
    t('Copy Diagnostics'),
  );
  const el = h(
    'div',
    null,
    h('h1.title', null, t('Permissions')),
    h('p.lede', null, t('What Wayward needs from {0}, and whether it has it.', isWindows() ? 'Windows' : 'macOS')),
    banner,
    h('h2.group', null, isWindows() ? t('Windows permissions') : t('macOS permissions')),
    osBox,
    isWindows() ? null : h('p.foot-hint', null, t('System Settings lists Wayward’s helper as “Wayward”, so that’s the switch to turn on. If it’s on but Wayward still says it isn’t allowed, or it won’t turn on, use Reset: Wayward removes its entry and asks again.')),
    h('h2.group', null, t('Wayward on {0}', thisComputer())),
    parts,
    h('h2.group', null, t('Troubleshooting')),
    h(
      'div.button-row.flush',
      null,
      h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'core.restart' }) }, t('Restart Engine')),
      copy,
      h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'open.logs' }) }, t('Open Logs')),
      h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'onboarding.open' }) }, t('Run Setup Again')),
    ),
  );
  const row = (label: string, hint: string, p: HTMLElement, ...actions: (HTMLElement | null)[]) =>
    h('div.row.status-row', null, h('div.row-text', null, h('div.label', null, label), hint ? h('div.hint', null, hint) : null), h('div.actions', null, ...actions.filter(Boolean), p));
  const btn = (text: string, onclick: () => void) => h('button.btn', { type: 'button', onclick }, text);
  /** Not granted: Allow… and Reset (removes Wayward's entry, then asks again). Only while the driver can answer. */
  const grantActions = (granted: boolean | undefined, kind: 'accessibility' | 'screenRecording', connected: boolean) =>
    granted === false && connected ? [btn(t('Allow…'), () => wayward.send({ type: 'permissions.request', kind })), btn(t('Reset'), () => wayward.send({ type: 'permissions.reset', kind }))] : [];
  return {
    el,
    update: (st) => {
      const s = st.status;
      const problem = firstProblem(st);
      banner.hidden = !problem;
      if (problem) {
        banner.replaceChildren(
          h('div.banner-text', null, h('b', null, problem.title), h('span', null, problem.detail)),
          h('button.btn.primary', { type: 'button', onclick: () => fix(problem) }, fixHere(problem)),
        );
      }
      const core = coreStatusText(st);
      const drv = driverStatus(s, st);
      const ax = grantStatus(s?.permissions?.accessibility);
      const sr = grantStatus(s?.permissions?.screenRecording);
      const mic = micStatus(st.microphone);
      osBox.replaceChildren(
        // Windows has no Accessibility or Screen Recording grants.
        ...(isWindows()
          ? []
          : [
              row(t('Screen Recording'), t('Lets Wayward see the window it’s working in.'), pill(sr.text, sr.tone), ...grantActions(s?.permissions?.screenRecording, 'screenRecording', s?.driver === 'connected')),
              row(t('Accessibility'), t('Lets Wayward read and press buttons in other apps.'), pill(ax.text, ax.tone), ...grantActions(s?.permissions?.accessibility, 'accessibility', s?.driver === 'connected')),
            ]),
        row(t('Microphone'), t('On all the time while Always Listening is on. Otherwise only after the talk shortcut.'), pill(mic.text, mic.tone), st.microphone === 'not-determined' ? btn(t('Allow…'), () => wayward.send({ type: 'mic.request' })) : st.microphone === 'denied' ? btn(t('Open {0}', osSettingsName()), () => wayward.send({ type: 'open.privacy', pane: 'microphone' })) : null),
      );
      const tier = s?.tier ?? st.detectedTier;
      const models = s?.models ?? [];
      const modelState = models.some((m) => m.state === 'error')
        ? { text: t('Error'), tone: 'bad' as const }
        : models.some((m) => m.state === 'downloading' || m.state === 'loading')
          ? { text: t('Getting ready'), tone: 'busy' as const }
          : models.length && models.every((m) => m.state === 'warm' || m.state === 'cold' || m.role === 'thinker')
            ? { text: t('Ready'), tone: 'ok' as const }
            : models.length
              ? { text: t('Not downloaded'), tone: 'idle' as const }
              : { text: t('Unknown'), tone: 'idle' as const };
      const speech = s?.voice === 'ready' ? { text: t('Ready'), tone: 'ok' as const } : s?.voice === 'error' ? { text: t('Error'), tone: 'bad' as const } : { text: t('Not installed'), tone: 'idle' as const };
      parts.replaceChildren(
        row(t('Screen helper'), isWindows() ? t('WaywardDriver. Reads and uses your apps’ controls, and has no network code.') : t('WaywardDriver. Holds the two permissions above and has no network code.'), pill(drv.text, drv.tone), s && s.driver !== 'connected' && s.driver !== 'connecting' ? btn(t('Set Up'), () => wayward.send({ type: 'driver.install' })) : null),
        row(t('Engine'), st.core.state === 'failed' ? (st.core.detail ?? t('It crashed and didn’t start again on its own.')) : t('Runs tasks and the safety checks.'), pill(core.text, core.tone), st.core.state === 'failed' ? btn(t('Restart'), () => wayward.send({ type: 'core.restart' })) : null),
        row(t('Models'), t('{0} profile, chosen for {1}’s memory.', TIERS[tier].name, thisComputer()), pill(modelState.text, modelState.tone), btn(t('Models…'), () => navigate('models'))),
        row(t('Speech recognition'), t('Understands what you say, on this computer.'), pill(speech.text, speech.tone)),
      );
    },
  };
}

const SECTIONS: Section[] = [
  { id: 'general', title: m('General'), icon: ICONS.general, build: general },
  { id: 'voice', title: m('Voice'), icon: ICONS.voice, build: voice },
  { id: 'privacy', title: m('Safety & Privacy'), icon: ICONS.privacy, build: privacy },
  { id: 'shortcuts', title: m('Shortcuts'), icon: ICONS.shortcuts, build: shortcuts },
  { id: 'models', title: m('Models'), icon: ICONS.models, build: models },
  { id: 'permissions', title: m('Permissions'), icon: ICONS.permissions, build: permissions },
];

function navigate(id: string): void {
  // 'status' was the Permissions page's old name.
  const want = id === 'status' ? 'permissions' : id;
  const section = SECTIONS.find((s) => s.id === want) ?? SECTIONS[0]!;
  for (const b of Array.from(side.querySelectorAll<HTMLButtonElement>('.nav'))) {
    if (b.dataset.id === section.id) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  if (!state) return;
  const built = section.build();
  built.update(state);
  built.el.classList.add('fade-in');
  content.replaceChildren(built.el);
  ($('#pane') as HTMLElement).scrollTop = 0;
  current = { id: section.id, update: built.update };
  document.title = t('{0} – Wayward', t(section.title));
}

function buildSide(): void {
  side.append(
    h('div.brand', null, h('div.logo', { html: markSvg() }), h('div', null, h('b', null, t('Wayward')), h('small', { id: 'ver' }, ''))),
    ...SECTIONS.map((s) => h('button.nav', { type: 'button', 'data-id': s.id, onclick: () => navigate(s.id) }, h('span', { html: s.icon, 'aria-hidden': 'true' }), t(s.title))),
  );
  side.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const buttons = Array.from(side.querySelectorAll<HTMLButtonElement>('.nav'));
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const next = buttons[(i + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]!;
    next.focus();
    navigate(next.dataset.id!);
  });
}

window.addEventListener('keydown', (e) => {
  if (isCloseShortcut(e)) wayward.send({ type: 'window.close' });
});

buildSide();
void wayward.invoke({ type: 'state.get' }).then((s) => {
  state = s;
  $('#ver').textContent = s.mock ? t('{0} · demo', s.version) : s.version;
  if (!current) navigate('general');
});

// Settings › Voice › Language changed the app's language: redraw in it.
onLanguage(() => {
  for (const b of Array.from(side.querySelectorAll<HTMLButtonElement>('.nav'))) {
    const section = SECTIONS.find((x) => x.id === b.dataset.id);
    if (section) b.lastChild!.textContent = t(section.title);
  }
  if (state) $('#ver').textContent = state.mock ? t('{0} · demo', state.version) : state.version;
  const focused = document.activeElement?.id;
  if (current) navigate(current.id);
  if (focused) document.getElementById(focused)?.focus();
});

wayward.on((push) => {
  if (push.kind === 'state') {
    state = push.state;
    current?.update(push.state);
  } else if (push.kind === 'settings-section') {
    navigate(push.section);
  } else if (push.kind === 'snapshot') {
    document.body.classList.toggle('snapshot', push.on);
  }
});
