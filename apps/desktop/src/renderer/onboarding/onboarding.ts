// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * First-run onboarding (PLAN §5.12): welcome and privacy, this Mac's tier,
 * models, microphone, Accessibility and Screen Recording for WaywardDriver, a
 * practice task the user asks for out loud (or types), then shortcuts,
 * autonomy and the deny list. Finishing sets `onboarded: true`.
 */

import './onboarding.css';

import { formatCombo } from '../../shared/hotkeys.ts';
import type { AppState } from '../../shared/ipc.ts';
import { TIERS } from '../../shared/ipc.ts';
import { isWindows, thisComputer } from '../../shared/platform.ts';
import { m, t } from '../../shared/i18n.ts';
import { PRACTICE_APP, type PracticeView, practicePhrase } from '../../shared/practice.ts';
import { $, announce, h, isCloseShortcut, wayward, onLanguage, prefersReducedMotion } from '../shared/bridge.ts';
import { denyList, hotkeyField, pill, segmented } from '../shared/controls.ts';
import { markSvg } from '../shared/mark.ts';
import { voiceOverShortcutNotice } from '../shared/voiceover.ts';
import { AUTONOMY_OPTIONS, driverStatus, grantStatus, micStatus, modelTone, ROLE_NAMES } from '../shared/status.ts';

const side = $('#side');
const stage = $('#stage');
const foot = $('#foot');
const live = $('#live');

let state: AppState | null = null;
let step = 0;
let practiced = false;
let update: ((s: AppState) => void) | null = null;
const visited = new Set<number>([0]);
let practiceView: PracticeView | null = null;
let meter: Meter | null = null;
let lastSaid = '';

const CHECK = '<svg viewBox="0 0 12 12"><path d="M2.5 6.3 L5 8.6 L9.6 3.6"/></svg>';

interface Step {
  title: string;
  build: () => { el: HTMLElement; update?: (s: AppState) => void; next?: { label: string; enabled?: (s: AppState) => boolean; skip?: string } };
}

const ICON = {
  local: '<svg viewBox="0 0 20 20"><rect x="2.5" y="3.5" width="15" height="10" rx="1.8"/><path d="M7 17h6M10 13.5V17"/></svg>',
  account: '<svg viewBox="0 0 20 20"><circle cx="10" cy="7" r="3.2"/><path d="M3.8 17c.9-3 3.4-4.6 6.2-4.6s5.3 1.6 6.2 4.6M3 3l14 14"/></svg>',
  control: '<svg viewBox="0 0 20 20"><path d="M10 2.5 16 4.8v4.4c0 3.7-2.6 6.5-6 7.8-3.4-1.3-6-4.1-6-7.8V4.8Z"/><path d="M7.2 10 9.2 12 13 8"/></svg>',
  stop: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7.2"/><rect x="7.4" y="7.4" width="5.2" height="5.2" rx="0.8"/></svg>',
};

function hk(s: AppState) {
  return { ptt: formatCombo(s.settings.pushToTalk), entry: formatCombo(s.prefs.entryHotkey), stop: formatCombo(s.settings.stopHotkey) };
}

// ── Steps ───────────────────────────────────────────────────────────────────

const ALL_STEPS: Step[] = [
  {
    title: m('Welcome'),
    build: () => ({
      el: h(
        'div.hero',
        null,
        h('div.hero-mark', { html: markSvg(), 'aria-hidden': 'true' }),
        h('h1.big', null, t('Meet Wayward.')),
        h('p.lede', null, t('Say what you want done, and Wayward does it in your apps, the way you would. It’s quick, it’s careful, and it works for you alone.')),
        h(
          'ul.promises',
          null,
          h('li', null, h('span.ic', { html: ICON.local }), h('div', null, h('b', null, t('Everything stays on {0}', thisComputer())), h('span', null, t('Speech, screens and models run locally. Nothing is uploaded unless you add a computer of your own.')))),
          h('li', null, h('span.ic', { html: ICON.account }), h('div', null, h('b', null, t('No account, no telemetry')), h('span', null, t('There’s nothing to sign up for, and Wayward doesn’t phone home.')))),
          h('li', null, h('span.ic', { html: ICON.control }), h('div', null, h('b', null, t('It asks before anything you can’t undo')), h('span', null, t('Sending, deleting and paying wait for your OK, with the details on a card, unless you choose Full autonomy.')))),
          h('li', null, h('span.ic', { html: ICON.stop }), h('div', null, h('b', null, t('You can always take over')), h('span', null, t('Touch the mouse or keyboard and Wayward pauses. A shortcut stops it at once.')))),
        ),
      ),
      next: { label: t('Get Started') },
    }),
  },
  {
    title: isWindows() ? m('This PC') : m('This Mac'),
    build: () => {
      const box = h('div.box');
      const calib = h('div.hint', { style: 'margin-top:10px' });
      const el = h(
        'div',
        null,
        h('h1.title', null, t('Here’s what {0} gets', thisComputer())),
        h('p.lede', null, t('Wayward picks models that fit your memory and still leave room for your browser, chat and editor.')),
        box,
        h('div.button-row', { style: 'display:flex;gap:8px;margin-top:14px;align-items:center' }, h('button.btn', { type: 'button', onclick: () => { calib.textContent = t('Measuring… about 20 seconds.'); wayward.send({ type: 'calibrate' }); } }, t('Run a Speed Test')), calib),
      );
      return {
        el,
        update: (s) => {
          const tier = s.calibration?.tier ?? s.status?.tier ?? s.detectedTier;
          const f = TIERS[tier];
          box.replaceChildren(
            h('div.tier', null, h('div.tier-badge', null, f.name.charAt(0)), h('div', null, h('div.tier-name', null, `${f.name} profile`), h('div.tier-meta', null, t('{0} GB memory · {1}', s.memGB, s.chip)))),
            h(
              'div.facts-grid',
              null,
              h('div', null, h('small', null, t('Wayward may use')), h('span', null, f.budget)),
              h('div', null, h('small', null, t('Target speed')), h('span', null, f.targets)),
              h('div', null, h('small', null, t('Pilot')), h('span', null, f.pilot)),
              h('div', null, h('small', null, t('Grounder')), h('span', null, f.grounder)),
              h('div', null, h('small', null, t('Context')), h('span', null, `${f.context} tokens`)),
              h('div', null, h('small', null, t('Download')), h('span', null, f.download)),
            ),
          );
          if (s.calibration) calib.textContent = t('Prefill {0} tok/s, decode {1} tok/s.', s.calibration.prefillTokPerSec ?? '–', s.calibration.decodeTokPerSec ?? '–');
        },
      };
    },
  },
  {
    title: m('Models'),
    build: () => {
      const list = h('div.box');
      const btn = h('button.btn.primary', { type: 'button', onclick: () => wayward.send({ type: 'models.prepare' }) }, t('Download & Prepare')) as HTMLButtonElement;
      const note = h('div.hint', { style: 'margin:0' });
      const el = h(
        'div',
        null,
        h('h1.title', null, t('Get the models')),
        h('p.lede', null, t('A one-time download. It continues in the background, so you can keep going.')),
        list,
        h('div', { style: 'display:flex;gap:12px;align-items:center;margin-top:14px' }, btn, note),
      );
      return {
        el,
        update: (s) => {
          const models = s.status?.models ?? [];
          if (!models.length) {
            list.replaceChildren(h('div.model', null, h('div', null, h('div.name', null, t('Waiting for Wayward’s engine…')), h('div.role', null, s.core.detail ?? t('It reports which models {0} needs.', thisComputer()))), pill(t('Waiting'), 'busy')));
            btn.disabled = true;
            return;
          }
          list.replaceChildren(
            ...models.map((m) => {
              const tone = modelTone(m.state);
              const prog = s.modelProgress[m.role];
              const pct = /(\d+)%/.exec(prog?.detail ?? m.detail ?? '')?.[1];
              const busy = m.state === 'downloading' || m.state === 'loading';
              return h(
                'div.model',
                null,
                h('div', null, h('div.name', null, m.name), h('div.role', null, (ROLE_NAMES[m.role] ? t(ROLE_NAMES[m.role]!) : m.role))),
                pill(tone.text, tone.tone),
                busy ? h('div.progress', { class: pct ? '' : 'indeterminate', role: 'progressbar', 'aria-valuenow': pct ?? undefined, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': t('{0} progress', m.name) }, h('i', { style: pct ? `width:${pct}%` : '' })) : null,
                busy && prog?.detail ? h('div.detail', null, prog.detail) : null,
                m.state === 'error' && m.detail ? h('div.detail', { role: 'status' }, m.detail) : null,
              );
            }),
          );
          const ready = models.every((m) => m.state === 'warm' || m.state === 'cold');
          const busy = models.some((m) => m.state === 'downloading' || m.state === 'loading');
          btn.disabled = ready || busy;
          const failed = models.some((m) => m.state === 'error');
          btn.textContent = ready ? t('All Set') : busy ? t('Preparing…') : failed ? t('Try Again') : t('Download & Prepare');
          note.textContent = ready ? t('Models are ready.') : busy ? t('You can continue while this finishes.') : '';
        },
      };
    },
    // next defined by default
  },
  {
    title: m('Microphone'),
    build: () => {
      const status = h('div');
      const acts = h('div.acts');
      const el = h(
        'div',
        null,
        h('h1.title', null, t('Let Wayward hear you')),
        h('p.lede', null, t('Wayward keeps the microphone on and answers to its name, like a speaker you can talk to. Speech is transcribed on {0} and never saved; anything not addressed to Wayward is dropped. You can turn this off in Settings and use a shortcut instead.', thisComputer())),
        h('div.box', null, h('div.perm', { id: 'micperm' }, h('div', null, h('h3', null, t('Microphone')), h('p', null, isWindows() ? t('Windows has one switch for desktop apps, in Settings › Privacy & security › Microphone. It needs to be on.') : t('macOS asks once. Choose Allow.'))), status, acts)),
      );
      return {
        el,
        update: (s) => {
          const m = micStatus(s.microphone);
          status.replaceChildren(pill(m.text, m.tone));
          $('#micperm', el).classList.toggle('granted', s.microphone === 'granted');
          acts.replaceChildren(
            ...(s.microphone === 'granted'
              ? [h('span.hint', { style: 'margin:0' }, s.settings.alwaysListening ? t('Ready. Say “{0}, …” any time.', s.settings.wakeWord) : t('Ready. Press {0} any time to talk.', hk(s).ptt))]
              : s.microphone === 'denied' || s.microphone === 'restricted'
                ? [h('button.btn.primary', { type: 'button', onclick: () => wayward.send({ type: 'open.privacy', pane: 'microphone' }) }, t('Open Microphone Settings')), h('span.hint', { style: 'margin:0' }, t('Turn on Wayward, then come back.'))]
                : [h('button.btn.primary', { type: 'button', onclick: () => wayward.send({ type: 'mic.request' }) }, t('Allow Microphone'))]),
          );
        },
        next: { label: t('Continue'), skip: t('I’ll type instead') },
      };
    },
  },
  {
    title: m('Permissions'),
    build: () => {
      const driverRow = h('div');
      const cards = h('div.box');
      const el = h(
        'div',
        null,
        h('h1.title', null, t('Give WaywardDriver its two permissions')),
        h('p.lede', null, t('WaywardDriver is Wayward’s small, separate helper, and the only part that can see and use your screen. Click Allow… and macOS adds it to the list in System Settings (it may be shown as “Wayward”); turn that switch on. Wayward notices the change by itself; you don’t need to quit or restart anything.')),
        driverRow,
        cards,
      );
      const card = (kind: 'accessibility' | 'screenRecording', title: string, why: string, granted: boolean | undefined, locked: boolean) => {
        const g = grantStatus(granted);
        return h(
          'div.perm',
          { class: `${granted ? 'granted' : ''} ${locked ? 'locked' : ''}` },
          h('div', null, h('h3', null, title), h('p', null, why)),
          pill(g.text, g.tone),
          granted
            ? null
            : h(
                'div',
                { style: 'grid-column:1/-1' },
                h('div.acts', null, h('button.btn.primary', { type: 'button', disabled: locked, onclick: () => wayward.send({ type: 'permissions.request', kind }) }, t('Allow…')), h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'open.privacy', pane: kind }) }, t('Open System Settings'))),
                h('div.sysrow', { 'aria-hidden': 'true' }, h('span.appicon', { html: markSvg() }), h('span.nm', null, t('Wayward')), h('span.arrow', null, t('turn this on →')), h('span.fake-switch')),
                h(
                  'p.stuck',
                  null,
                  t('Switch already on, won’t stay on, or missing? Don’t add Wayward with the + button: that allows the app, not WaywardDriver. '),
                  h('button.linkbtn', { type: 'button', disabled: locked, onclick: () => wayward.send({ type: 'permissions.reset', kind }) }, t('Reset and ask again')),
                ),
              ),
        );
      };
      return {
        el,
        update: (s) => {
          const d = driverStatus(s.status, s);
          const connected = s.status?.driver === 'connected';
          driverRow.replaceChildren(
            connected
              ? h('span')
              : h(
                  'div.box',
                  { style: 'margin-bottom:12px' },
                  h('div.perm', null, h('div', null, h('h3', null, t('Set up WaywardDriver')), h('p', null, d.detail || t('Registers the helper so it starts with your Mac.'))), pill(d.text, d.tone), s.status && s.status.driver !== 'connecting' ? h('div.acts', null, h('button.btn.primary', { type: 'button', onclick: () => wayward.send({ type: 'driver.install' }) }, t('Set Up WaywardDriver'))) : null),
                ),
          );
          const p = s.status?.permissions ?? undefined;
          cards.replaceChildren(
            card('accessibility', t('Accessibility'), t('Lets WaywardDriver read buttons and fields and press them for you.'), p?.accessibility, !connected),
            card('screenRecording', t('Screen Recording'), t('Lets WaywardDriver see the window it’s working in when there’s no button to read. Wayward never records video.'), p?.screenRecording, !connected || !p?.accessibility),
          );
        },
        next: { label: t('Continue'), enabled: (s) => !!s.status?.permissions?.accessibility && !!s.status?.permissions?.screenRecording, skip: t('Do this later') },
      };
    },
  },
  {
    title: m('Practice'),
    build: () => {
      const sayLabel = h('small');
      const phrase = h('span.phrase');
      const canvas = h('canvas.meter', { 'aria-hidden': 'true' });
      const listen = h('div.listen');
      const text = h('div.listen-text');
      const heard = h('div.heard');
      const acts = h('div.acts');
      const note = h('p.hint', { style: 'margin:12px 0 0' });
      const typed = h('div.practice-alt', null, h('button.btn', { type: 'button', onclick: () => wayward.send({ type: 'practice', action: 'type' }) }, t('Type It Instead')), h('span.hint', { id: 'typehint', style: 'margin:0' }));
      listen.append(canvas, h('div.listen-body', null, text, heard), acts);
      meter = makeMeter(canvas);
      const el = h(
        'div',
        null,
        h('h1.title', null, t('Try it: ask Wayward')),
        h('p.lede', null, t('Say the line below the way you’ll talk to Wayward from now on. It opens {0}, {1} and types a line. Nothing is saved or sent.', PRACTICE_APP, isWindows() ? 'opens a new tab' : 'starts a new document')),
        h('div.box', null, h('div.practice', null, h('p.say', { style: 'margin-top:0' }, sayLabel, phrase), listen, typed)),
        note,
      );
      return {
        el,
        update: (s) => {
          const k = hk(s);
          const ambient = s.settings.alwaysListening;
          const pv = practiceView;
          sayLabel.textContent = ambient ? t('Say') : t('Press {0}, then say', k.ptt);
          phrase.textContent = `“${practicePhrase(ambient ? s.settings.wakeWord : null)}”`;
          $('#typehint', typed).replaceChildren(t('or press '), h('kbd', null, k.entry), t(' and type it.'));
          const blocked = micBlocker(s);
          let line: { text: string; tone?: 'ok' | 'warn'; say?: string } = { text: '' };
          let buttons: HTMLElement[] = [];
          let hearing = false;
          if (pv?.phase === 'running') {
            hearing = pv.mic !== 'off';
            line = { text: t('Wayward heard you and is on it. Watch for its orange cursor in {0}.', PRACTICE_APP), say: t('Wayward heard you and is starting the practice task.') };
          } else if (pv?.addressed) {
            hearing = true;
            line = { text: t('Listening…'), say: t('Wayward is listening.') };
          } else if (blocked) {
            line = { text: blocked.text, tone: 'warn', say: blocked.text };
            buttons = blocked.acts;
          } else {
            hearing = !!pv && pv.mic !== 'off';
            if (pv?.result === 'ok') line = { text: t('✓ Nicely done. That’s how you ask Wayward for anything.'), tone: 'ok', say: t('Practice task done. Nicely done.') };
            else if (pv?.retry) line = { text: t('I heard “{0}”. For this practice, say the line above.', clip(pv.retry, 80)), say: t('Wayward heard: {0}. For this practice, say the line above.', pv.retry) };
            else if (pv?.result === 'failed') line = { text: t('That didn’t finish. Try saying it again, or skip for now.'), tone: 'warn', say: t('The practice task didn’t finish. Try again, or skip for now.') };
            else if (pv?.mic === 'ambient') line = { text: t('Listening for “{0}”…', s.settings.wakeWord) };
            else if (!ambient || pv?.mic === 'session') line = { text: t('Press {0} when you’re ready.', k.ptt) };
            else line = { text: t('Getting the microphone ready…') };
            if (!ambient || !pv || pv.mic === 'off') buttons = [h('button.btn.primary', { type: 'button', onclick: () => wayward.send({ type: 'practice', action: 'talk' }) }, t('Start Talking'))];
          }
          text.className = `listen-text ${line.tone ?? ''}`;
          text.textContent = line.text;
          heard.textContent = pv?.addressed && pv.partial ? `“${pv.partial}”` : '';
          heard.hidden = !heard.textContent;
          acts.replaceChildren(...buttons);
          listen.classList.toggle('on', hearing);
          listen.classList.toggle('addressed', !!pv?.addressed);
          if (hearing) meter?.start();
          else meter?.stop();
          note.textContent = actBlocker(s) ?? '';
          note.hidden = !note.textContent;
          // Announce changes of state, not every word of the transcript.
          if (line.say && line.say !== lastSaid) announce(live, line.say);
          lastSaid = line.say ?? '';
        },
        next: { label: t('Continue'), enabled: () => practiced, skip: t('Skip practice') },
      };
    },
  },
  {
    title: m('Make It Yours'),
    build: () => {
      const s = state!;
      const ptt = hotkeyField({ label: t('Talk to Wayward'), hint: t('Press to start talking, press again to send.'), value: s.settings.pushToTalk, onChange: (v) => wayward.send({ type: 'settings.set', patch: { pushToTalk: v } }) });
      const entry = hotkeyField({ label: t('Type a task'), value: s.prefs.entryHotkey, onChange: (v) => wayward.send({ type: 'prefs.set', patch: { entryHotkey: v } }) });
      const autonomy = segmented({
        label: t('How much Wayward does on its own'),
        value: s.settings.autonomy,
        options: AUTONOMY_OPTIONS().map((o) => ({ value: o.value, label: o.label })),
        hint: t('Auto gets on with ordinary steps, gives you 3 seconds to stop changes, and waits for your OK on what can’t be undone. Full never asks.'),
        onChange: (v) => wayward.send({ type: 'settings.set', patch: { autonomy: v } }),
      });
      const deny = denyList({ value: s.settings.denyApps, onChange: (ids) => wayward.send({ type: 'settings.set', patch: { denyApps: ids } }) });
      const vo = h('div');
      const el = h(
        'div',
        null,
        h('h1.title', null, t('Make it yours')),
        h('p.lede', null, t('You can change all of this later in Settings.')),
        h('h2.group', null, t('Shortcuts')),
        vo,
        h('div.box', null, ptt.el, entry.el),
        h('h2.group', null, t('Autonomy')),
        h('div.box', null, autonomy.el),
        h('h2.group', null, t('Apps Wayward won’t touch')),
        h('div.box', null, deny.el),
      );
      return {
        el,
        update: (st) => {
          ptt.set(st.settings.pushToTalk);
          entry.set(st.prefs.entryHotkey);
          autonomy.set(st.settings.autonomy);
          const notice = voiceOverShortcutNotice(st);
          vo.replaceChildren(...(notice ? [notice] : []));
        },
        next: { label: t('Start Using Wayward') },
      };
    },
  },
];

/** Windows has no Accessibility or Screen Recording grants to give (core starts the driver), so no Permissions step. */
const STEPS = isWindows() ? ALL_STEPS.filter((s) => s.title !== 'Permissions') : ALL_STEPS;

// ── Practice helpers ────────────────────────────────────────────────────────

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** Why Wayward can't hear the practice line right now, with what to do about it. */
function micBlocker(s: AppState): { text: string; acts: HTMLElement[] } | null {
  if (s.microphone === 'denied' || s.microphone === 'restricted') {
    return { text: isWindows() ? t('Wayward isn’t allowed to use the microphone, so it can’t hear you. Turn on microphone access for desktop apps in Settings, or type the line instead.') : t('Wayward isn’t allowed to use the microphone, so it can’t hear you. Turn on Wayward in System Settings, or type the line instead.'), acts: [h('button.btn.primary', { type: 'button', onclick: () => wayward.send({ type: 'open.privacy', pane: 'microphone' }) }, t('Open Microphone Settings'))] };
  }
  if (s.microphone !== 'granted') {
    return { text: t('Wayward needs the microphone to hear you. Allow it, or type the line instead.'), acts: [h('button.btn.primary', { type: 'button', onclick: () => wayward.send({ type: 'mic.request' }) }, t('Allow Microphone'))] };
  }
  if (s.core.state !== 'up' && s.core.state !== 'mock') return { text: t('Wayward’s engine isn’t running yet, so it can’t listen. You can type the line instead.'), acts: [] };
  if (s.status && s.status.voice !== 'ready') return { text: t('Speech recognition is still getting ready (it comes with the models). You can type the line instead.'), acts: [] };
  return null;
}

/** Why the practice task couldn't act yet, if so. */
function actBlocker(s: AppState): string | null {
  const st = s.status;
  if (!st) return null;
  // Windows has no Accessibility or Screen Recording grants: the driver only has to be running.
  if (isWindows() && st.driver !== 'connected') return t('WaywardDriver isn’t running yet, so Wayward can’t use Notepad. Check Settings › Status, or skip this for now.');
  if (!isWindows() && (st.driver !== 'connected' || !st.permissions?.accessibility || !st.permissions?.screenRecording)) return t('WaywardDriver doesn’t have its permissions yet, so Wayward can’t use TextEdit. Go back to Permissions, or skip this for now.');
  if (st.models.some((m) => m.state === 'downloading' || m.state === 'absent' || m.state === 'error')) return t('The models are still getting ready; the practice runs once they are.');
  return null;
}

interface Meter {
  level(v: number): void;
  start(): void;
  stop(): void;
}

/** The HUD's waveform, small: a short scrolling history of real input levels. */
function makeMeter(canvas: HTMLCanvasElement): Meter {
  const BARS = 9;
  const levels = new Float32Array(BARS);
  let target = 0;
  let smooth = 0;
  let raf = 0;
  let lastPush = 0;
  let t0 = 0;
  const draw = (now: number, still = false) => {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const hgt = canvas.clientHeight;
    if (!w || !hgt) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    smooth += (target - smooth) * 0.35;
    target *= 0.92;
    if (now - lastPush > 55) {
      lastPush = now;
      levels.copyWithin(0, 1);
      levels[BARS - 1] = smooth;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#d35e1f';
    const gap = 2;
    const barW = Math.max(1.5, (w - gap * (BARS - 1)) / BARS);
    const reduced = prefersReducedMotion();
    for (let i = 0; i < BARS; i++) {
      const idle = reduced || still ? 0.08 : 0.09 + 0.05 * Math.sin((now - t0) / 380 + i * 0.6);
      const bh = Math.max(2, Math.max(idle, levels[i]!) * hgt);
      ctx.globalAlpha = 0.3 + 0.7 * (i / (BARS - 1)) ** 1.4;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.roundRect(i * (barW + gap), hgt / 2 - bh / 2, barW, bh, barW / 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  };
  return {
    level(v) {
      target = Math.min(1, Math.sqrt(Math.max(0, v)) * 1.05);
    },
    start() {
      if (raf) return;
      t0 = performance.now();
      const loop = (now: number) => {
        raf = requestAnimationFrame(loop);
        draw(now);
      };
      raf = requestAnimationFrame(loop);
    },
    stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      levels.fill(0);
      target = 0;
      smooth = 0;
      // Flat, dimmed bars: the mic isn't on.
      requestAnimationFrame((now) => draw(now, true));
    },
  };
}

// ── Shell ───────────────────────────────────────────────────────────────────

function drawSide(): void {
  const items = STEPS.map((s, i) => {
    const done = visited.has(i + 1) || (i < step);
    const btn = h(
      'button',
      { type: 'button', class: done && i !== step ? 'done' : '', disabled: !visited.has(i) && i > step, onclick: () => go(i) },
      h('span.n', { html: done && i !== step ? CHECK : String(i + 1) }),
      t(s.title),
    );
    if (i === step) btn.setAttribute('aria-current', 'step');
    return h('li', null, btn);
  });
  side.replaceChildren(
    h('div.brand', null, h('div.logo', { html: markSvg() }), h('div', null, h('b', null, t('Wayward')), h('small', null, t('Setup')))),
    h('ol.steps-nav', null, ...items),
    h('div.spacer'),
    h('div.side-foot', null, t('Wayward runs locally. You can rerun setup any time from Settings.')),
  );
}

function drawFoot(next?: Next): void {
  const n = next ?? { label: t('Continue') };
  const enabled = !n.enabled || (state ? n.enabled(state) : false);
  const last = step === STEPS.length - 1;
  const parts: (HTMLElement | null)[] = [
    step > 0 ? h('button.btn.ghost', { type: 'button', onclick: () => go(step - 1) }, t('Back')) : h('span'),
    h('div.spacer'),
    n.skip && !enabled ? h('button.btn.ghost', { type: 'button', onclick: () => go(step + 1) }, n.skip) : null,
    h(
      'button.btn.primary.large',
      {
        type: 'button',
        id: 'next',
        disabled: !enabled,
        onclick: () => {
          if (last) wayward.send({ type: 'onboarding.finish' });
          else go(step + 1);
        },
      },
      n.label,
    ),
  ];
  foot.replaceChildren(...parts.filter((p): p is HTMLElement => !!p));
}

type Next = { label: string; enabled?: (s: AppState) => boolean; skip?: string };
let currentNext: Next | undefined;

const PRACTICE_STEP = STEPS.findIndex((s) => s.title === 'Practice');

function go(i: number): void {
  const from = step;
  step = Math.max(0, Math.min(STEPS.length - 1, i));
  visited.add(step);
  meter?.stop();
  meter = null;
  // Wayward listens for the practice line only while its step is on screen.
  if (from === PRACTICE_STEP && step !== PRACTICE_STEP) wayward.send({ type: 'practice', action: 'end' });
  if (step === PRACTICE_STEP) {
    lastSaid = '';
    wayward.send({ type: 'practice', action: 'begin' });
  }
  const built = STEPS[step]!.build();
  update = built.update ?? null;
  currentNext = built.next;
  if (state) update?.(state);
  built.el.classList.add('fade-in');
  stage.replaceChildren(built.el);
  stage.scrollTop = 0;
  drawSide();
  drawFoot(built.next);
  stage.focus();
  announce(live, t('Step {0} of {1}: {2}', step + 1, STEPS.length, t(STEPS[step]!.title)));
}

window.addEventListener('keydown', (e) => {
  if (isCloseShortcut(e)) wayward.send({ type: 'window.close' });
});

void wayward.invoke({ type: 'state.get' }).then((s) => {
  state = s;
  go(step);
});

onLanguage(() => {
  if (state) go(step);
});

wayward.on((push) => {
  if (push.kind === 'state') {
    state = push.state;
    update?.(push.state);
    drawFoot(currentNext);
  } else if (push.kind === 'sandbox-result') {
    practiced = practiced || push.ok;
    if (state) update?.(state);
    if (push.ok) announce(live, t('Practice task done.'));
  } else if (push.kind === 'practice') {
    practiceView = push.view;
    practiced = practiced || push.view.result === 'ok';
    if (state) update?.(state);
    drawFoot(currentNext);
  } else if (push.kind === 'level') {
    meter?.level(push.level);
  } else if (push.kind === 'onboarding-step') {
    go(push.step);
  } else if (push.kind === 'snapshot') {
    document.body.classList.toggle('snapshot', push.on);
  }
});
