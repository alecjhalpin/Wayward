// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Confirm card renderer. Approve is a click or the approve hotkey (main
 * registers it only while this card is up). Plain Return is never bound: this
 * panel never takes keyboard focus, so Return keeps going to the user's app.
 *
 * The decline button says what it declines ("Don't Send"); declining stops
 * the task, as the stop hotkey does. Notable risk under Auto counts down
 * along the top bar and core goes ahead when it runs out (closing the card
 * with reason 'countdown'); the countdown holds while the pointer is on the
 * card, so there's time to read it.
 */

import './confirm.css';

import type { ConfirmRequest } from '@wayward/protocol';

import type { HudHotkeys } from '../../shared/ipc.ts';
import { $, h, wayward, prefersReducedMotion } from '../shared/bridge.ts';
import { m, t, uiLanguage } from '../../shared/i18n.ts';

/** Fact labels core puts on a card (safety/classify.ts), for translation. */
export const FACT_LABELS = [m('App'), m('To'), m('Cc'), m('Subject'), m('Conversation'), m('Items'), m('Amount'), m('Control'), m('Text'), m('URL'), m('Shortcut')];

const card = $('#card');
const chip = $('#chip');
const appEl = $('#app');
const title = $('#title');
const facts = $('#facts');
const cancel = $('#cancel') as HTMLButtonElement;
const approve = $('#approve') as HTMLButtonElement;
const countText = $('#countText');
const barFill = $('#barFill');
const voice = $('#voice');
const after = $('#after');
const stamp = $('#stamp');

let current: ConfirmRequest | null = null;
let timer = 0;
/** The running countdown: total and when it ends, or the time left while held. */
let countdown: { totalMs: number; endsAt: number; heldLeftMs: number | null } | null = null;
let hovering = false;

const SHIELD = '<svg viewBox="0 0 16 16"><path d="M8 1.8 L13.2 3.8 V7.6 C13.2 10.8 11 13.2 8 14.3 C5 13.2 2.8 10.8 2.8 7.6 V3.8 Z"/><path d="M8 5.2 V8.6"/><circle cx="8" cy="10.9" r="0.4" fill="currentColor"/></svg>';
const DOT = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.6"/><path d="M8 5 V8.4 L10.2 9.8"/></svg>';
/** Wayward never goes ahead sooner than this after the pointer leaves a held card (core keeps the same floor). */
const MIN_RESUME_MS = 1500;

function cap(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function show(c: ConfirmRequest, hk: HudHotkeys): void {
  current = c;
  window.clearInterval(timer);
  countdown = null;
  stamp.className = 'stamp';
  stamp.textContent = '';
  const severe = c.risk === 'irreversible' || c.risk === 'floor';
  const counting = !severe && !!c.countdownSec && c.countdownSec > 0;
  card.className = `card ${c.risk}`;
  card.style.animation = 'none';
  void card.offsetWidth;
  card.style.animation = '';

  chip.innerHTML = severe ? SHIELD : DOT;
  chip.append(severe ? t('Can’t be undone') : t('Worth a look'));
  appEl.textContent = c.app?.name ? t('in {0}', c.app.name) : '';
  title.textContent = c.title;
  // VoiceOver names the card by its window title: say what it's for.
  document.title = t('Wayward needs your OK: {0}', c.title);
  facts.replaceChildren(...c.facts.flatMap((f) => [h('dt', null, t(f.label)), h('dd', null, f.value)]), h('dt', null, t('You asked')), h('dd.asked', null, `“${c.request}”`));

  // The action's verb ("Send", "Don't send") is English; another language says Approve and Cancel.
  const ownVerb = !!c.verb && c.verb !== 'yes' && uiLanguage().lang === 'en';
  const verb = ownVerb ? cap(c.verb!) : t('Approve');
  const decline = counting ? t('Not Now') : ownVerb ? `Don’t ${cap(c.verb!)}` : t('Cancel');
  approve.className = `btn ${severe ? 'danger' : 'primary'}`;
  approve.replaceChildren(verb, h('kbd', { 'aria-label': hk.approve }, hk.approve));
  approve.setAttribute('aria-label', t('{0}. Shortcut {1}', verb, hk.approve));
  cancel.replaceChildren(decline, h('kbd', { 'aria-label': hk.stop }, hk.stop));
  cancel.setAttribute('aria-label', t('{0}: stops the task. Shortcut {1}', decline, hk.stop));
  const say = ownVerb ? `say “${c.verb} it” or “don’t ${c.verb}”` : t('say “yes” or “no”');
  voice.textContent = hk.wake ? t('Or {0}', say) : t('Or press {0} and {1}', hk.ptt, say);
  after.textContent = t('Declining stops the task');

  if (counting) startCountdown(c.countdownSec! * 1000);
  else card.classList.remove('counting');
  approve.disabled = false;
  cancel.disabled = false;
  measure();
}

// ── Countdown along the top bar; held while the pointer is on the card ─────

function leftMs(): number {
  if (!countdown) return 0;
  return countdown.heldLeftMs ?? Math.max(0, countdown.endsAt - Date.now());
}

function drawCountdown(): void {
  if (!countdown) return;
  const left = leftMs();
  const secs = Math.ceil(left / 1000);
  if (countdown.heldLeftMs != null) countText.textContent = t('Held while the pointer is here');
  else countText.textContent = left > 0 ? t('Going ahead in {0} s · hover to hold', secs) : t('Going ahead…');
  barFill.style.transform = `scaleX(${(1 - left / countdown.totalMs).toFixed(4)})`;
  card.classList.toggle('held', countdown.heldLeftMs != null);
  if (left <= 0) window.clearInterval(timer);
}

function startCountdown(totalMs: number): void {
  card.classList.add('counting');
  countdown = { totalMs, endsAt: Date.now() + totalMs, heldLeftMs: null };
  if (hovering) hold(true);
  drawCountdown();
  timer = window.setInterval(drawCountdown, prefersReducedMotion() ? 1000 : 50);
}

function hold(on: boolean): void {
  if (!current || !countdown) return;
  if (on && countdown.heldLeftMs == null) {
    countdown.heldLeftMs = leftMs();
  } else if (!on && countdown.heldLeftMs != null) {
    const left = Math.max(MIN_RESUME_MS, countdown.heldLeftMs);
    countdown.heldLeftMs = null;
    countdown.endsAt = Date.now() + left;
    // The bar shows the time left of the whole; never jump backwards past it.
    countdown.totalMs = Math.max(countdown.totalMs, left);
  } else {
    return;
  }
  wayward.send({ type: 'confirm.hold', confirmId: current.confirmId, on });
  drawCountdown();
}

card.addEventListener('mouseenter', () => {
  hovering = true;
  hold(true);
});
card.addEventListener('mouseleave', () => {
  hovering = false;
  hold(false);
});

function closed(confirmId: string, approved: boolean, reason: string): void {
  if (!current || current.confirmId !== confirmId) return;
  window.clearInterval(timer);
  countdown = null;
  approve.disabled = true;
  cancel.disabled = true;
  stamp.className = `stamp on ${approved ? 'ok' : 'no'}`;
  stamp.textContent = approved ? (reason === 'countdown' ? t('Going ahead') : t('Approved')) : reason === 'stopped' ? t('Stopped') : t('Declined');
  current = null;
}

approve.addEventListener('click', () => {
  if (current) wayward.send({ type: 'confirm.reply', confirmId: current.confirmId, approve: true });
});
cancel.addEventListener('click', () => {
  if (current) wayward.send({ type: 'confirm.reply', confirmId: current.confirmId, approve: false });
});

function measure(): void {
  requestAnimationFrame(() => wayward.send({ type: 'confirm.resize', height: Math.ceil(card.getBoundingClientRect().height) }));
}
new ResizeObserver(() => measure()).observe(card);

wayward.on((push) => {
  if (push.kind === 'confirm') show(push.confirm, push.hotkeys);
  else if (push.kind === 'confirm-closed') closed(push.confirmId, push.approved, push.reason);
  else if (push.kind === 'snapshot') document.body.classList.toggle('snapshot', push.on);
});
