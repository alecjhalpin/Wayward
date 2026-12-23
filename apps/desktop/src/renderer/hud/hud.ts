// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * HUD renderer: draws a HudView from main. Main owns the state machine; this
 * file only renders, animates, measures its height and forwards the few
 * things the user can do here (type a task, answer, stop, click an action).
 *
 * Two shapes: a one-row pill while Wayward listens and before its first step,
 * and a taller card when there is something to read or answer (entry,
 * asking, paused, done, error) or steps to follow: once a task has taken a
 * step, the card lists the recent ones and the one under way.
 */

import './hud.css';

import type { HudMode, HudStep, HudView } from '../../shared/ipc.ts';
import { $, announce, h, wayward, onLanguage, prefersReducedMotion } from '../shared/bridge.ts';
import { ALERT_SVG, CHECK_SVG, CROSS_SVG, markSvg, PAUSE_SVG } from '../shared/mark.ts';
import { t, tn } from '../../shared/i18n.ts';

const hud = $('#hud');
const badge = $('#badge');
const eyebrow = $('#eyebrow');
const headline = $('#headline');
const sub = $('#sub');
const trail = $('#trail');
const stepsEl = $('#steps');
const footer = $('#footer');
const hideline = $('#hideline');
const live = $('#live');
const alertRegion = $('#alert');
const entryForm = $('#entryForm') as HTMLFormElement;
const entry = $('#entry') as HTMLInputElement;
const col = $('#col');
const wave = $('#wave') as HTMLCanvasElement;

let view: HudView | null = null;
let badgeKind = '';
let lastAnnounce = '';
/** The done view whose full step list the user opened ("Show 4 steps"). */
let expandedKey = '';

// ── Icons for steps ─────────────────────────────────────────────────────────

const STEP_ICON: Record<HudStep['outcome'], string> = {
  ok: '<svg viewBox="0 0 16 16"><path d="M3.5 8.4 L6.6 11.3 L12.5 4.8"/></svg>',
  fastpath: '<svg viewBox="0 0 16 16"><path d="M9 2.5 L4.5 9 H8 L7 13.5 L11.5 7 H8 Z" fill="currentColor" stroke-width="1.2"/></svg>',
  failed: '<svg viewBox="0 0 16 16"><path d="M4.5 4.5 L11.5 11.5 M11.5 4.5 L4.5 11.5"/></svg>',
  denied: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5"/><path d="M4.2 11.8 L11.8 4.2"/></svg>',
  skipped: '<svg viewBox="0 0 16 16"><path d="M4 8 H12 M9 5 L12 8 L9 11"/></svg>',
};

// ── Shape ───────────────────────────────────────────────────────────────────

/** A task under way that has taken a step: the card that lists its steps. */
function isWorking(v: HudView): boolean {
  return (v.mode === 'thinking' || v.mode === 'acting' || v.mode === 'confirming') && v.steps.length > 0 && typeof v.steering !== 'string';
}

/** One-row pill: nothing to read beyond a line. */
function isCompact(v: HudView): boolean {
  switch (v.mode) {
    case 'listening':
      return !v.detail;
    case 'transcribing':
      return true;
    case 'thinking':
    case 'acting':
    case 'confirming':
      return !isWorking(v);
    default:
      return false;
  }
}

/** Most steps the done card lists when opened. */
const STEPS_OPEN = 6;

/** How many recent steps to list; the pill lists none. */
function stepsShown(v: HudView): number {
  if (v.mode === 'done' && expandedKey === v.taskKey) return STEPS_OPEN;
  if (v.mode === 'done' && !v.ok) return 3;
  if (v.mode === 'paused') return 2;
  if (isWorking(v)) return 3;
  return 0;
}

/**
 * The step under way in the working card, after the finished ones. Always
 * a line, so the card keeps its height as Wayward switches between thinking
 * and acting several times a step (issue #21): between actions, the next
 * step is being worked out.
 */
function currentStep(v: HudView): string {
  if (v.mode === 'confirming') return t('Waiting for your OK');
  const last = v.steps[v.steps.length - 1];
  if (v.mode === 'acting' && v.headline && v.headline !== last?.text) return v.headline;
  return t('Working out the next step…');
}

/** Both views are the working card of the same task: the card stays put and only its lines change. */
function sameCard(a: HudView | null, b: HudView): boolean {
  return !!a && a.taskKey === b.taskKey && isWorking(a) && isWorking(b);
}

// ── Rendering ───────────────────────────────────────────────────────────────

function setBadge(mode: HudMode, ok: boolean): void {
  let kind = 'mark';
  if (mode === 'done') kind = ok ? 'check' : 'cross';
  else if (mode === 'error') kind = 'alert';
  else if (mode === 'paused') kind = 'pause';
  if (kind === badgeKind) return;
  badgeKind = kind;
  badge.innerHTML = kind === 'check' ? CHECK_SVG : kind === 'cross' ? CROSS_SVG : kind === 'alert' ? ALERT_SVG : kind === 'pause' ? PAUSE_SVG : markSvg();
}

function kbd(text: string, label?: string): HTMLElement {
  return h('kbd', label ? { 'aria-label': label } : null, text);
}

/** Eyebrow for the taller shape (the pill has none). */
function eyebrowFor(v: HudView): { text: string; live?: boolean; count?: string } {
  if (isWorking(v)) {
    if (v.mode === 'confirming') return { text: t('Needs your OK'), count: t('step {0}', v.steps.length + 1) };
    return { text: t('Working'), count: t('step {0}', v.steps.length + 1) };
  }
  switch (v.mode) {
    case 'listening':
      return { text: t('Listening'), live: true };
    case 'paused':
      return { text: t('Paused') };
    case 'asking':
      return { text: t('Wayward asks') };
    case 'done':
      return { text: v.ok ? t('Done') : t('Couldn’t finish'), count: v.meta || undefined };
    case 'error':
      return { text: t('Something’s wrong'), count: v.meta || undefined };
    case 'update':
      return { text: v.update?.phase === 'ready' ? t('Update ready') : t('Updating') };
    default:
      return { text: '' };
  }
}

function renderEyebrow(v: HudView): void {
  const eb = eyebrowFor(v);
  eyebrow.replaceChildren(...[eb.live ? h('span.live-dot') : null, eb.text, eb.count ? h('span.count', null, `· ${eb.count}`) : null].filter((x): x is HTMLElement | string => !!x));
}

function renderHeadline(v: HudView): void {
  headline.className = 'headline';
  headline.replaceChildren();
  if (typeof v.steering === 'string' && (v.mode === 'thinking' || v.mode === 'acting' || v.mode === 'paused')) {
    // Words spoken over a running task: they steer it once said.
    if (v.steering) headline.append(h('span.run', null, `“${v.steering}”`, h('span.caret')));
    else headline.append(h('span.run.placeholder', null, t('Listening…')));
    return;
  }
  if (isWorking(v)) {
    // The task itself; its steps follow below.
    headline.textContent = v.request || t('Working on it');
    return;
  }
  switch (v.mode) {
    case 'listening': {
      if (v.partial) {
        const words = v.partial.split(' ');
        const tail = words.slice(-3).join(' ');
        const head = words.slice(0, -3).join(' ');
        headline.append(h('span.run', null, head ? `${head} ` : '', h('span.tail', null, tail), h('span.caret')));
      } else {
        headline.append(h('span.run.placeholder', null, v.detail ? t('Say your answer…') : v.conversation ? t('Still listening') : t('Listening…')));
      }
      return;
    }
    case 'transcribing':
      headline.append(h('span.run.shimmer', null, v.partial || v.request || t('Transcribing…')));
      return;
    case 'thinking':
      headline.append(h('span.run.shimmer', null, v.request ? `“${v.request}”` : v.headline || t('Working out what to do…')));
      return;
    case 'acting':
      headline.append(h('span.run', null, v.headline || t('Working…')));
      if (v.steps.length) headline.append(h('span.meta', null, t('step {0}', v.steps.length)));
      return;
    case 'confirming':
      headline.append(h('span.flag', null, t('Needs your OK')), h('span.run.dim', null, v.headline));
      return;
    case 'entry':
      return;
    default:
      headline.textContent = v.headline;
  }
}

/** Long live transcripts keep their newest words in view, fading out at the left. */
function fitTail(): void {
  const run = headline.querySelector<HTMLElement>('.run');
  if (!run) return;
  headline.classList.remove('clip-start');
  if (run.scrollWidth > headline.clientWidth + 1) headline.classList.add('clip-start');
}

trail.addEventListener('transitionend', () => {
  if (view?.mode === 'listening') fitTail();
});

function renderSub(v: HudView): void {
  sub.replaceChildren();
  switch (v.mode) {
    case 'listening':
      if (v.detail) sub.textContent = v.detail;
      return;
    case 'paused':
      if (v.detail) sub.append(`${v.detail}. `);
      if (v.ambient) sub.append(t('Say “{0}, resume” or press ', v.wakeWord), kbd(v.hotkeys.ptt), '.');
      else sub.append(t('Press '), kbd(v.hotkeys.ptt), t(' to resume.'));
      return;
    case 'error':
      sub.textContent = v.detail;
      return;
    case 'update':
      // What changed, if the release says; otherwise what happens next.
      sub.textContent = v.update?.notes || v.detail;
      return;
    default:
  }
}

function stopButton(v: HudView): HTMLElement {
  return h(
    'button.btn.ghost.stop',
    { type: 'button', 'aria-label': t('Stop, {0}', v.hotkeys.stop), onclick: () => wayward.send({ type: 'hud.stop' }) },
    t('Stop'),
    kbd(v.hotkeys.stop),
  );
}

function renderTrail(v: HudView): void {
  trail.replaceChildren();
  if (v.mode === 'listening') {
    // Once words arrive the hint steps aside for them.
    const quiet = !!v.partial;
    trail.append(
      v.conversation && !quiet
        ? h('span.hint', null, t('say “stop listening” to end'))
        : v.ambient
        ? h('span.hint', { class: quiet ? 'quiet' : '' }, t('pause to send'))
        : h('span.hint', { class: quiet ? 'quiet' : '' }, t('pause or press'), kbd(v.hotkeys.ptt), t('to send')),
    );
  } else if (v.mode === 'thinking' || v.mode === 'acting' || v.mode === 'confirming' || v.mode === 'paused' || v.mode === 'transcribing') {
    trail.append(stopButton(v));
  } else if (v.mode === 'update' && v.update?.phase === 'ready') {
    trail.append(
      h('button.btn.ghost.act', { type: 'button', onclick: () => wayward.send({ type: 'hud.action', id: 'update-later' }) }, t('Later')),
      h('button.btn.primary.act', { type: 'button', onclick: () => wayward.send({ type: 'hud.action', id: 'update-restart' }) }, t('Restart')),
    );
  }
}

const SPINNER = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>';

function renderSteps(v: HudView): void {
  const shown = stepsShown(v) ? v.steps.slice(-stepsShown(v)) : [];
  const now = isWorking(v) ? currentStep(v) : '';
  stepsEl.classList.toggle('has', shown.length > 0 || !!now);
  stepsEl.classList.toggle('working', isWorking(v));
  if (!shown.length && !now) {
    stepsEl.replaceChildren();
    return;
  }
  const existing = new Map<string, Element>();
  for (const li of Array.from(stepsEl.children)) {
    const key = (li as HTMLElement).dataset.key;
    if (key) existing.set(key, li);
  }
  const frag = document.createDocumentFragment();
  shown.forEach((s, i) => {
    const key = `${v.taskKey}:${s.index}:${s.outcome}`;
    const latest = i === shown.length - 1 && v.mode !== 'done' && !now;
    let li = existing.get(key) as HTMLElement | undefined;
    if (!li) {
      li = h(
        'li',
        { 'data-key': key, class: `${s.outcome} risk-${s.risk}` },
        h('span.ic', { html: STEP_ICON[s.outcome], 'aria-label': s.outcome === 'ok' || s.outcome === 'fastpath' ? 'done' : s.outcome }),
        h('span.t', null, s.text, s.detail ? h('small', null, s.detail) : null),
      );
    }
    li.classList.toggle('latest', latest);
    frag.append(li);
  });
  if (now) {
    const key = `${v.taskKey}:now`;
    let li = existing.get(key) as HTMLElement | undefined;
    if (!li) li = h('li.now', { 'data-key': key }, h('span.ic.spin', { html: SPINNER, 'aria-hidden': 'true' }), h('span.t'));
    li.querySelector('.t')!.textContent = now;
    li.classList.toggle('waiting', v.mode === 'confirming');
    frag.append(li);
  }
  stepsEl.replaceChildren(frag);
}

function renderFooter(v: HudView): void {
  footer.replaceChildren();
  if (v.mode === 'error' && v.action) {
    // A problem with a fix stays until it's fixed or dismissed.
    const id = v.action.id;
    footer.append(
      h('button.btn.primary.act', { type: 'button', onclick: () => wayward.send({ type: 'hud.action', id }) }, v.action.label),
      h('button.btn.ghost.act', { type: 'button', onclick: () => wayward.send({ type: 'hud.close' }) }, t('Dismiss')),
    );
  } else if (isWorking(v)) {
    // Taking over only works while Wayward acts, but the line keeps its place
    // (hidden) the rest of the time so the card doesn't change height.
    const idle = v.mode !== 'acting';
    footer.append(h('span', { class: idle ? 'idle' : '', 'aria-hidden': idle ? 'true' : null }, t('Move the mouse or type to take over')));
  } else if (v.mode === 'done' && v.steps.length) {
    // A finished task keeps its steps one click away.
    const n = v.steps.length;
    const listed = Math.min(n, stepsShown(v));
    if (listed < n && expandedKey !== v.taskKey) {
      const open = () => {
        expandedKey = v.taskKey;
        if (view) render(view);
      };
      footer.append(h('button.linkish', { type: 'button', onclick: open }, listed ? t('Show more steps') : n === 1 ? t('Show the step') : t('Show {0} steps', n)));
    } else if (listed < n) {
      footer.append(h('span', null, t('and {0} earlier', n - listed)));
    }
  } else if (v.mode === 'entry') {
    footer.append(
      h('span', null, kbd('↩', t('Return')), t('Run')),
      h('span', null, kbd('esc', t('Escape')), t('Close')),
      v.ambient ? h('span', null, t('or say “{0}, …”', v.wakeWord)) : h('span', null, t('or press'), kbd(v.hotkeys.ptt), t('to speak')),
    );
  } else if (v.mode === 'asking') {
    footer.append(
      h('span', null, kbd('↩', t('Return')), t('Answer')),
      v.ambient || v.hearing ? h('span', null, t('or just say it')) : h('span', null, t('or press'), kbd(v.hotkeys.ptt), t('and say it')),
    );
  } else if (v.mode === 'update' && v.update) {
    footer.append(
      h('button.linkish', { type: 'button', onclick: () => wayward.send({ type: 'hud.action', id: 'update-notes' }) }, t('What’s new')),
      h('span', null, v.update.phase === 'ready' ? t('Or it installs when Wayward quits') : t('Downloading in the background')),
    );
  }
}

let hideAnim: Animation | null = null;
function renderHideline(v: HudView): void {
  hideAnim?.cancel();
  hideAnim = null;
  const on = v.mode === 'done' && !!v.hideAt && !prefersReducedMotion();
  hideline.classList.toggle('on', on);
  if (on && v.hideAt) {
    const remaining = Math.max(0, v.hideAt - Date.now());
    hideAnim = hideline.firstElementChild!.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: remaining, easing: 'linear', fill: 'forwards' });
    if (hovering) hideAnim.pause();
  }
}

function accessibleSummary(v: HudView): { text: string; assertive: boolean } {
  switch (v.mode) {
    case 'listening':
      return { text: t('Listening.'), assertive: false };
    case 'thinking':
      return { text: t('Thinking.'), assertive: false };
    case 'acting':
      return { text: v.headline, assertive: false };
    case 'confirming':
      return { text: t('Wayward needs your OK: {0}. Approve with {1}, or decline with {2}.', v.headline, v.hotkeys.approve, v.hotkeys.stop), assertive: true };
    case 'paused':
      return { text: v.ambient ? t('Paused. Say “{0}, resume” or press {1}.', v.wakeWord, v.hotkeys.ptt) : t('Paused. Press {0} to resume.', v.hotkeys.ptt), assertive: true };
    case 'asking':
      return { text: t('Wayward asks: {0}', v.headline), assertive: true };
    case 'done':
      return { text: `${v.ok ? t('Done') : t('Couldn’t finish')}: ${v.headline}`, assertive: false };
    case 'error':
      return { text: `${v.headline}. ${v.detail}`, assertive: true };
    case 'update':
      return { text: v.update?.phase === 'ready' ? t('{0}. Restart now, or it installs when Wayward quits.', v.headline) : v.headline, assertive: false };
    default:
      return { text: '', assertive: false };
  }
}

const EASE = 'cubic-bezier(0.22, 0.9, 0.24, 1)';

function play(el: Element, frames: Keyframe[], duration: number): void {
  if (prefersReducedMotion()) return;
  el.animate(frames, { duration, easing: EASE });
}

function render(next: HudView): void {
  const prev = view;
  view = next;
  const modeChanged = !prev || prev.mode !== next.mode;
  hud.dataset.mode = next.mode;
  if (next.mode === 'hidden') {
    // Main fades the window out; the next show measures afresh.
    lastHeight = 0;
    stopWave();
    // Main forgets the pointer when it hides; match it so the next hover reports.
    hovering = false;
    sentPointer = 'false:false';
    return;
  }
  const appearing = !prev || prev.mode === 'hidden';
  const wasCompact = hud.classList.contains('compact');
  const compact = isCompact(next);
  hud.classList.toggle('compact', compact);
  hud.classList.toggle('failed', next.mode === 'done' && !next.ok);
  // The waveform shows whenever Wayward can hear without its name, on any pill.
  const waving = next.mode === 'listening' || (!!next.hearing && next.mode !== 'entry');
  hud.classList.toggle('hearing', waving);

  setBadge(next.mode, next.ok);
  renderEyebrow(next);
  renderHeadline(next);
  renderSub(next);
  renderTrail(next);
  renderSteps(next);
  renderFooter(next);
  renderHideline(next);
  if (next.mode === 'listening' || next.mode === 'transcribing') fitTail();

  if (next.mode === 'entry' || next.mode === 'asking') {
    entry.placeholder = next.mode === 'entry' ? t('What should Wayward do?') : t('Type your answer…');
    $('#entryLabel').textContent = next.mode === 'entry' ? t('Task for Wayward') : t('Answer: {0}', next.headline);
    if (modeChanged) {
      entry.value = '';
      window.setTimeout(() => entry.focus(), 30);
    }
  }

  if (appearing) {
    play(hud, [{ opacity: 0, transform: 'translateY(-4px) scale(0.985)' }, { opacity: 1, transform: 'none' }], 220);
  } else if (modeChanged && !sameCard(prev, next)) {
    // A short crossfade; a bigger lift when the shape changes.
    const lift = wasCompact !== compact ? 4 : 2;
    play(col, [{ opacity: 0, transform: `translateY(${lift}px)` }, { opacity: 1, transform: 'none' }], 200);
    play(trail, [{ opacity: 0 }, { opacity: 1 }], 200);
  } else if (next.mode === 'acting' && !isWorking(next) && prev && prev.headline !== next.headline) {
    // Each new action eases in rather than snapping (on the pill; the card's headline is the task and stays still).
    play(headline, [{ opacity: 0.25, transform: 'translateX(-3px)' }, { opacity: 1, transform: 'none' }], 180);
  }

  const a = accessibleSummary(next);
  if (a.text && a.text !== lastAnnounce) {
    lastAnnounce = a.text;
    announce(a.assertive ? alertRegion : live, a.text);
    // This window never takes focus, and VoiceOver skips live regions outside the focused app.
    wayward.send({ type: 'hud.announce', text: a.text, assertive: a.assertive });
  }
  if (waving) startWave();
  else stopWave();
  measure();
  syncPointer();
}

// ── Height ──────────────────────────────────────────────────────────────────

let lastHeight = 0;
function measure(): void {
  // Synchronous, so main hears the height right after a show and can size
  // the window before it appears.
  const height = Math.ceil(hud.getBoundingClientRect().height);
  if (height && height !== lastHeight) {
    lastHeight = height;
    wayward.send({ type: 'hud.resize', height });
  }
}
new ResizeObserver(() => {
  if (view && view.mode !== 'hidden') measure();
}).observe(hud);

// ── Waveform: a short scrolling history of real input levels ────────────────

const BARS = 14;
const levels = new Float32Array(BARS);
let target = 0;
let smooth = 0;
let raf = 0;
let lastPush = 0;
let t0 = performance.now();

function onLevel(level: number): void {
  // Perceptual curve: quiet speech still moves the bars.
  target = Math.min(1, Math.sqrt(Math.max(0, level)) * 1.05);
  hud.style.setProperty('--lvl', target.toFixed(3));
}

function startWave(): void {
  if (raf) return;
  t0 = performance.now();
  const loop = (now: number) => {
    raf = requestAnimationFrame(loop);
    drawWave(now);
  };
  raf = requestAnimationFrame(loop);
}

function stopWave(): void {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  levels.fill(0);
  target = 0;
  smooth = 0;
  hud.style.setProperty('--lvl', '0');
}

function drawWave(now: number): void {
  const dpr = window.devicePixelRatio || 1;
  const w = wave.clientWidth;
  const hgt = wave.clientHeight;
  if (!w || !hgt) return;
  if (wave.width !== Math.round(w * dpr) || wave.height !== Math.round(hgt * dpr)) {
    wave.width = Math.round(w * dpr);
    wave.height = Math.round(hgt * dpr);
  }
  const ctx = wave.getContext('2d');
  if (!ctx) return;
  smooth += (target - smooth) * 0.35;
  target *= 0.92; // decay between level messages
  if (now - lastPush > 55) {
    lastPush = now;
    levels.copyWithin(0, 1);
    levels[BARS - 1] = smooth;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, hgt);
  const style = getComputedStyle(document.documentElement);
  const accent = style.getPropertyValue('--accent').trim() || '#d35e1f';
  const gap = 2;
  const barW = Math.max(1.5, (w - gap * (BARS - 1)) / BARS);
  const mid = hgt / 2;
  const reduced = prefersReducedMotion();
  for (let i = 0; i < BARS; i++) {
    const age = i / (BARS - 1);
    const idle = reduced ? 0.06 : 0.07 + 0.05 * Math.sin((now - t0) / 380 + i * 0.6);
    const v = Math.max(idle, levels[i]!);
    const bh = Math.max(2, v * hgt);
    const x = i * (barW + gap);
    ctx.globalAlpha = 0.25 + 0.75 * age ** 1.4;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.roundRect(x, mid - bh / 2, barW, bh, barW / 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

// ── Input ───────────────────────────────────────────────────────────────────

entryForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = entry.value.trim();
  if (!text || !view) return;
  if (view.mode === 'entry') wayward.send({ type: 'hud.submit', text });
  else if (view.mode === 'asking') wayward.send({ type: 'hud.answer', text });
  entry.value = '';
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    wayward.send({ type: 'hud.close' });
  }
});

// ── Pointer: hover holds auto-hide; over a control, main lets the HUD take clicks ─

let hovering = false;
let sentPointer = '';
const CONTROL = 'button, input, a, [data-control]';

function syncPointer(target?: EventTarget | null): void {
  let control = false;
  if (hovering) {
    control = target instanceof Element ? !!target.closest(CONTROL) : !!hud.querySelector(`${CONTROL.split(', ').map((s) => `${s}:hover`).join(', ')}`);
  }
  const key = `${hovering}:${control}`;
  if (key === sentPointer) return;
  sentPointer = key;
  wayward.send({ type: 'hud.hover', on: hovering, control });
}

hud.addEventListener('mouseenter', () => {
  hovering = true;
  hideAnim?.pause();
  syncPointer();
});
hud.addEventListener('mouseleave', () => {
  hovering = false;
  hideAnim?.play();
  syncPointer();
});
hud.addEventListener('mouseover', (e) => syncPointer(e.target));

onLanguage(() => {
  if (view) render(view);
});

wayward.on((push) => {
  if (push.kind === 'hud') render(push.view);
  else if (push.kind === 'level') onLevel(push.level);
  else if (push.kind === 'snapshot') document.body.classList.toggle('snapshot', push.on);
});
