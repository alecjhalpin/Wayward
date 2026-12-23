/**
 * Practice Pad: a window Kelpie draws itself for the onboarding practice task
 * ("type hello into the box and press the blue button"). It reports success
 * to onboarding. It's a normal window, not content-protected, so the driver
 * can see and act in it.
 */

import './sandbox.css';

import { $, isCloseShortcut, kelpie } from '../shared/bridge.ts';
import { t } from '../../shared/i18n.ts';

const form = $('#form') as HTMLFormElement;
const box = $('#box') as HTMLInputElement;
const out = $('#out');
const loud = $('#loud') as HTMLInputElement;

out.textContent = t('Waiting for Kelpie…');

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = box.value.trim();
  const ok = text.toLowerCase().replace(/[.!]+$/, '') === 'hello';
  if (ok) {
    out.className = 'out ok';
    out.textContent = loud.checked ? t('✓ HELLO! You did it.') : t('✓ Kelpie typed “hello” and pressed the blue button.');
  } else {
    out.className = 'out';
    out.textContent = text ? t('The box says “{0}”. Try “hello”.', text) : t('The box is empty. Try typing “hello” first.');
  }
  kelpie.send({ type: 'sandbox.result', ok });
});

$('#clear').addEventListener('click', () => {
  box.value = '';
  out.className = 'out';
  out.textContent = t('Cleared.');
});

$('#shuffle').addEventListener('click', () => {
  box.value = box.value.split('').reverse().join('');
});

window.addEventListener('keydown', (e) => {
  if (isCloseShortcut(e)) kelpie.send({ type: 'window.close' });
});
