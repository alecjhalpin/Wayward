// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Form controls shared by Settings and Onboarding: switch, segmented control,
 * hotkey recorder, deny-list editor, status rows. Plain DOM, accessible by
 * keyboard and VoiceOver.
 */

import { comboFromEvent, formatCombo, modifierGlyphs, speakCombo, validateCombo } from '../../shared/hotkeys.ts';
import type { RunningApp } from '../../shared/ipc.ts';
import { appNameFromBundleId } from '../../shared/humanize.ts';
import { h, wayward } from './bridge.ts';
import { t } from '../../shared/i18n.ts';

let idSeq = 0;
export function uid(prefix = 'k'): string {
  idSeq += 1;
  return `${prefix}${idSeq}`;
}

// ── Switch ──────────────────────────────────────────────────────────────────

export function toggle(opts: { label: string; hint?: string; checked: boolean; onChange: (on: boolean) => void }): { el: HTMLElement; set: (on: boolean) => void } {
  const id = uid('sw');
  const input = h('input.switch', { type: 'checkbox', role: 'switch', id, 'aria-describedby': opts.hint ? `${id}-hint` : undefined }) as HTMLInputElement;
  input.checked = opts.checked;
  input.addEventListener('change', () => opts.onChange(input.checked));
  const el = h(
    'div.row',
    null,
    h('div.row-text', null, h('label', { for: id }, opts.label), opts.hint ? h('div.hint', { id: `${id}-hint` }, opts.hint) : null),
    input,
  );
  return { el, set: (on) => (input.checked = on) };
}

// ── Segmented control (radio group) ─────────────────────────────────────────

export function segmented<T extends string>(opts: {
  label: string;
  hint?: string;
  value: T;
  options: { value: T; label: string; hint?: string; badge?: string }[];
  onChange: (value: T) => void;
  /** Stacked choices with hints; `cards` puts them side by side. */
  vertical?: boolean;
  cards?: boolean;
}): { el: HTMLElement; set: (v: T) => void } {
  const name = uid('seg');
  const group = h('div.segmented', { role: 'radiogroup', 'aria-label': opts.label, class: opts.cards ? 'vertical cards' : opts.vertical ? 'vertical' : '' });
  const inputs: HTMLInputElement[] = [];
  for (const o of opts.options) {
    const id = uid('opt');
    const input = h('input', { type: 'radio', name, id, value: o.value }) as HTMLInputElement;
    input.checked = o.value === opts.value;
    input.addEventListener('change', () => {
      if (input.checked) opts.onChange(o.value);
    });
    inputs.push(input);
    group.append(input, h('label', { for: id }, h('span.seg-title', null, o.label, o.badge ? h('span.seg-badge', null, o.badge) : null), o.hint ? h('span.seg-hint', null, o.hint) : null));
  }
  const el = h('div.field', null, h('div.field-head', null, h('div.field-label', null, opts.label), opts.hint ? h('div.hint', null, opts.hint) : null), group);
  return {
    el,
    set: (v) => {
      for (const i of inputs) i.checked = i.value === v;
    },
  };
}

// ── Hotkey recorder ─────────────────────────────────────────────────────────

export function hotkeyField(opts: { label: string; hint?: string; value: string; onChange: (combo: string) => void; conflictsWith?: () => string[] }): { el: HTMLElement; set: (v: string) => void } {
  let value = opts.value;
  let recording = false;
  const id = uid('hk');
  const err = h('div.field-error', { id: `${id}-err`, role: 'alert' });
  const btn = h('button.hotkey', { type: 'button', id, 'aria-describedby': `${id}-err` }) as HTMLButtonElement;
  const show = (text: string, placeholder = false) => {
    btn.replaceChildren(h('span', { class: placeholder ? 'ph' : '' }, text));
  };
  const idle = () => {
    recording = false;
    btn.classList.remove('rec');
    show(formatCombo(value));
    btn.setAttribute('aria-label', `${opts.label}: ${speakCombo(value)}. Press to change.`);
  };
  idle();
  btn.addEventListener('click', () => {
    if (recording) {
      idle();
      return;
    }
    recording = true;
    err.textContent = '';
    btn.classList.add('rec');
    show(t('Type a shortcut…'), true);
    btn.setAttribute('aria-label', `${opts.label}: recording. Press the new shortcut, or Escape to cancel.`);
  });
  btn.addEventListener('blur', () => {
    if (recording) idle();
  });
  btn.addEventListener('keydown', (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      idle();
      return;
    }
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) {
      show(`${modifierGlyphs(e)}…`, true);
      return;
    }
    const combo = comboFromEvent(e);
    if (!combo) return;
    const problem = validateCombo(combo);
    if (problem) {
      err.textContent = `${formatCombo(combo)}: ${problem}`;
      show(`${formatCombo(combo)}`, true);
      btn.classList.add('shake');
      window.setTimeout(() => btn.classList.remove('shake'), 300);
      return;
    }
    if (opts.conflictsWith?.().includes(combo)) {
      err.textContent = t('{0} is already used by another Wayward shortcut.', formatCombo(combo));
      return;
    }
    value = combo;
    err.textContent = '';
    idle();
    opts.onChange(combo);
  });
  btn.addEventListener('keyup', (e) => {
    if (recording && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && btn.textContent?.endsWith('…')) show(t('Type a shortcut…'), true);
  });
  const el = h(
    'div.row',
    null,
    h('div.row-text', null, h('label', { for: id }, opts.label), opts.hint ? h('div.hint', null, opts.hint) : null, err),
    btn,
  );
  return {
    el,
    set: (v) => {
      value = v;
      if (!recording) idle();
    },
  };
}

// ── Deny list ───────────────────────────────────────────────────────────────

export function denyList(opts: { value: string[]; onChange: (ids: string[]) => void }): { el: HTMLElement; set: (ids: string[]) => void } {
  let ids = [...opts.value];
  let names = new Map<string, RunningApp>();
  const list = h('ul.deny', { 'aria-label': t('Apps Wayward won’t touch') });
  const picker = h('div.picker', { hidden: true });
  const addBtn = h('button.btn', { type: 'button', 'aria-expanded': 'false' }, t('+ Add an app…')) as HTMLButtonElement;

  const draw = () => {
    list.replaceChildren();
    if (ids.length === 0) list.append(h('li.empty', null, t('No apps. Wayward can work in any app except password managers and system security panes, which are always off limits.')));
    for (const id of ids) {
      const app = names.get(id);
      list.append(
        h(
          'li',
          null,
          app?.icon ? h('img', { src: app.icon, alt: '' }) : h('span.noicon', { 'aria-hidden': 'true' }),
          h('span.n', null, app?.name ?? appNameFromBundleId(id)),
          h('span.b', null, id),
          h(
            'button.btn.ghost.rm',
            {
              type: 'button',
              'aria-label': t('Remove {0}', app?.name ?? id),
              onclick: () => {
                ids = ids.filter((x) => x !== id);
                draw();
                opts.onChange(ids);
              },
            },
            t('Remove'),
          ),
        ),
      );
    }
  };

  const openPicker = async () => {
    const open = picker.hidden;
    picker.hidden = !open;
    addBtn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    picker.replaceChildren(h('div.hint', null, t('Looking at running apps…')));
    const apps = await wayward.invoke({ type: 'apps.running' });
    for (const a of apps) names.set(a.bundleId, a);
    const available = apps.filter((a) => !ids.includes(a.bundleId));
    picker.replaceChildren(
      ...(available.length
        ? available.map((a) =>
            h(
              'button.pick',
              {
                type: 'button',
                onclick: () => {
                  ids = [...ids, a.bundleId];
                  picker.hidden = true;
                  addBtn.setAttribute('aria-expanded', 'false');
                  draw();
                  opts.onChange(ids);
                  addBtn.focus();
                },
              },
              a.icon ? h('img', { src: a.icon, alt: '' }) : h('span.noicon'),
              h('span', null, a.name),
            ),
          )
        : [h('div.hint', null, t('Every running app is already on the list.'))]),
    );
    (picker.querySelector('button') as HTMLButtonElement | null)?.focus();
  };
  addBtn.addEventListener('click', () => void openPicker());
  picker.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      picker.hidden = true;
      addBtn.setAttribute('aria-expanded', 'false');
      addBtn.focus();
    }
  });

  // Names and icons for apps already on the list.
  void wayward
    .invoke({ type: 'apps.running' })
    .then((apps) => {
      names = new Map(apps.map((a) => [a.bundleId, a]));
      draw();
    })
    .catch(() => undefined);
  draw();
  const el = h('div.denywrap', null, list, h('div.deny-actions', null, addBtn), picker);
  return {
    el,
    set: (v) => {
      ids = [...v];
      draw();
    },
  };
}

// ── Status pill ─────────────────────────────────────────────────────────────

export type Tone = 'ok' | 'warn' | 'bad' | 'idle' | 'busy';

export function pill(text: string, tone: Tone): HTMLElement {
  return h('span.pill', { class: `pill-${tone}` }, h('i', { 'aria-hidden': 'true' }), text);
}
