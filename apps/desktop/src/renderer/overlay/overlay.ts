// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Agent cursor overlay for one display. Positions arrive as global points;
 * this window subtracts its display's origin, so a glide that crosses
 * displays is drawn half here and half on the neighbour, in step.
 *
 * Movement: a gentle arc (a quadratic curve bowed a little off the straight
 * line) with ease-in-out timing scaled by distance, so it reads as a hand on
 * a mouse rather than a teleport. Reduced motion: no glide, a short fade.
 */

import './overlay.css';

import type { OverlayMsg } from '../../shared/ipc.ts';
import { $, h, wayward, prefersReducedMotion } from '../shared/bridge.ts';

const cursor = $('#cursor');
const label = $('#label');
const highlights = $('#highlights');

let origin = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
let reduced = prefersReducedMotion();
let pos: { x: number; y: number } | null = null; // global
let anim: { from: { x: number; y: number }; to: { x: number; y: number }; ctrl: { x: number; y: number }; start: number; dur: number; click: boolean } | null = null;
let raf = 0;
const queue: { x: number; y: number; label?: string; click?: boolean }[] = [];
const highlightEls = new Map<number, HTMLElement>();

function place(p: { x: number; y: number }): void {
  cursor.style.transform = `translate3d(${p.x - origin.x}px, ${p.y - origin.y}px, 0)`;
}

function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function step(now: number): void {
  raf = 0;
  if (!anim) return;
  const t = Math.min(1, (now - anim.start) / anim.dur);
  const e = easeInOut(t);
  const u = 1 - e;
  const p = {
    x: u * u * anim.from.x + 2 * u * e * anim.ctrl.x + e * e * anim.to.x,
    y: u * u * anim.from.y + 2 * u * e * anim.ctrl.y + e * e * anim.to.y,
  };
  pos = p;
  place(p);
  if (t < 1) {
    raf = requestAnimationFrame(step);
    return;
  }
  const done = anim;
  anim = null;
  if (done.click) ripple(done.to);
  next();
}

function next(): void {
  const item = queue.shift();
  if (!item) return;
  moveTo(item);
}

function moveTo(item: { x: number; y: number; label?: string; click?: boolean }): void {
  if (item.label !== undefined) setLabel(item.label);
  cursor.classList.add('on');
  const to = { x: item.x, y: item.y };
  if (!pos) {
    pos = to;
    place(to);
    if (item.click) ripple(to);
    next();
    return;
  }
  const dx = to.x - pos.x;
  const dy = to.y - pos.y;
  const dist = Math.hypot(dx, dy);
  if (reduced || dist < 2) {
    pos = to;
    place(to);
    if (item.click) ripple(to);
    next();
    return;
  }
  // Bow the path slightly to one side, proportional to the distance.
  const bow = Math.min(90, dist * 0.12);
  const nx = -dy / dist;
  const ny = dx / dist;
  const ctrl = { x: pos.x + dx / 2 + nx * bow, y: pos.y + dy / 2 + ny * bow };
  // Short enough to arrive with the action: core waits up to 220 ms (CURSOR_LEAD_MS) before a pointer action fires.
  const dur = Math.max(140, Math.min(220, 120 + Math.sqrt(dist) * 5));
  anim = { from: { ...pos }, to, ctrl, start: performance.now(), dur, click: !!item.click };
  if (!raf) raf = requestAnimationFrame(step);
}

function enqueue(item: { x: number; y: number; label?: string; click?: boolean }): void {
  // A click at the point we're already gliding to rides along with that glide.
  if (item.click && anim && Math.abs(anim.to.x - item.x) < 2 && Math.abs(anim.to.y - item.y) < 2 && queue.length === 0) {
    anim.click = true;
    if (item.label !== undefined) setLabel(item.label);
    return;
  }
  if (item.click && !anim && pos && Math.abs(pos.x - item.x) < 2 && Math.abs(pos.y - item.y) < 2 && queue.length === 0) {
    if (item.label !== undefined) setLabel(item.label);
    ripple(pos);
    return;
  }
  queue.push(item);
  if (queue.length > 4) queue.splice(0, queue.length - 4); // never lag far behind core
  if (!anim) next();
}

function setLabel(text: string): void {
  if (!text) {
    label.classList.remove('on');
    return;
  }
  label.textContent = text;
  label.classList.add('on');
}

function ripple(p: { x: number; y: number }): void {
  cursor.classList.add('press');
  window.setTimeout(() => cursor.classList.remove('press'), 140);
  if (p.x < origin.x - 40 || p.y < origin.y - 40 || p.x > origin.x + origin.width + 40 || p.y > origin.y + origin.height + 40) return;
  const r = h('div.ripple');
  r.style.left = `${p.x - origin.x}px`;
  r.style.top = `${p.y - origin.y}px`;
  document.getElementById('stage')!.append(r);
  window.setTimeout(() => r.remove(), 600);
}

function highlight(id: number, rect: [number, number, number, number], text: string | undefined, ttlMs: number): void {
  const [x, y, w, hgt] = rect;
  const el = h('div.hl');
  el.style.left = `${x - origin.x - 3}px`;
  el.style.top = `${y - origin.y - 3}px`;
  el.style.width = `${w + 6}px`;
  el.style.height = `${hgt + 6}px`;
  if (text) {
    el.append(h('div.tag', null, text));
    if (y - origin.y < 34) el.classList.add('tag-below');
  }
  highlights.append(el);
  highlightEls.set(id, el);
  window.setTimeout(() => {
    el.classList.add('out');
    window.setTimeout(() => {
      el.remove();
      highlightEls.delete(id);
    }, 300);
  }, ttlMs);
}

function clear(): void {
  queue.length = 0;
  anim = null;
  cursor.classList.remove('on');
  setLabel('');
  window.setTimeout(() => {
    if (!cursor.classList.contains('on')) pos = null;
  }, 200);
  for (const el of highlightEls.values()) {
    el.classList.add('out');
    window.setTimeout(() => el.remove(), 300);
  }
  highlightEls.clear();
}

function handle(msg: OverlayMsg): void {
  switch (msg.kind) {
    case 'origin':
      origin = { x: msg.x, y: msg.y, width: msg.width, height: msg.height };
      reduced = msg.reducedMotion || prefersReducedMotion();
      if (pos) place(pos);
      return;
    case 'cursor':
      enqueue({ x: msg.x, y: msg.y, ...(msg.label !== undefined ? { label: msg.label } : {}), ...(msg.click ? { click: true } : {}) });
      return;
    case 'highlight':
      highlight(msg.id, msg.rect, msg.label, msg.ttlMs);
      return;
    case 'clear':
      clear();
      return;
    case 'hide-cursor':
      cursor.classList.remove('on');
      return;
  }
}

wayward.on((push) => {
  if (push.kind === 'overlay') handle(push.msg);
});
