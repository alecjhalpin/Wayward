// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * WAYWARD_SNAPSHOT_DIR=<dir>: plays every window state through the real
 * controller (feeding it synthetic core events), writes PNGs, and quits.
 *
 * For each state it writes `<name>-<theme>.png` from webContents.capturePage()
 * (vibrancy isn't part of that capture, so pages paint an opaque stand-in for
 * the material), and, when `screencapture` works, `<name>-<theme>-screen.png`
 * with the real composited window, vibrancy included.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { BrowserWindow, nativeTheme, screen } from 'electron';

import type { ConfirmRequest, CoreEvent, StepReport } from '@wayward/protocol';

import type { Controller } from './controller.ts';
import { scoped } from './log.ts';
import { push } from './windows.ts';

const run = promisify(execFile);
const log = scoped('snapshot');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runSnapshotTour(c: Controller, dir: string): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  const only = process.env.WAYWARD_SNAPSHOT_ONLY?.split(',').map((s) => s.trim());
  const themes = (process.env.WAYWARD_SNAPSHOT_THEMES ?? 'light,dark').split(',') as ('light' | 'dark')[];
  const written: string[] = [];
  let screenOk = true;

  const want = (name: string) => !only || only.some((o) => name.startsWith(o));

  const markSnapshot = (on: boolean) => {
    for (const win of BrowserWindow.getAllWindows()) push(win, { kind: 'snapshot', on });
  };

  const shoot = async (win: BrowserWindow | null | undefined, name: string, theme: string, opts: { screen?: boolean } = {}) => {
    if (!win || win.isDestroyed() || !want(name)) return;
    const base = path.join(dir, `${name}-${theme}`);
    markSnapshot(true);
    await sleep(120);
    const image = await win.webContents.capturePage();
    fs.writeFileSync(`${base}.png`, image.toPNG());
    written.push(`${base}.png`);
    if (opts.screen !== false && screenOk) {
      markSnapshot(false);
      await sleep(160);
      const id = /^window:(\d+):/.exec(win.getMediaSourceId())?.[1];
      if (id) {
        try {
          await run('/usr/sbin/screencapture', ['-x', '-o', `-l${id}`, `${base}-screen.png`], { timeout: 8000 });
          written.push(`${base}-screen.png`);
        } catch (error) {
          screenOk = false;
          log.warn('screencapture unavailable; only capturePage images', error);
        }
      }
    }
    markSnapshot(false);
  };

  const shootRegion = async (name: string, theme: string, rect: { x: number; y: number; width: number; height: number }) => {
    if (!screenOk || !want(name)) return;
    const file = path.join(dir, `${name}-${theme}-screen.png`);
    try {
      await run('/usr/sbin/screencapture', ['-x', `-R${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`, file], { timeout: 8000 });
      written.push(file);
    } catch (error) {
      log.warn('region capture failed', error);
    }
  };

  const ev = (e: CoreEvent) => c.onCoreEvent(e);
  const levels = async (ms: number) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      const t = (Date.now() - start) / 1000;
      const env = 0.5 + 0.5 * Math.sin(t * 7.3) * Math.sin(t * 2.1 + 1);
      c.hud.level(Math.max(0.02, Math.min(1, env * 0.85 + Math.random() * 0.12)));
      await sleep(20);
    }
  };

  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  const at = (fx: number, fy: number) => ({ x: Math.round(wa.x + wa.width * fx), y: Math.round(wa.y + wa.height * fy) });

  for (const theme of themes) {
    nativeTheme.themeSource = theme;
    await sleep(400);
    c.debugReset();
    await sleep(300);
    const task = `snap-${theme}`;
    const request = 'Email the Q4 report to Dana';

    // Entry
    c.debugOpenEntry();
    await sleep(450);
    await c.hud.window?.webContents.executeJavaScript(`document.getElementById('entry').value = 'Open Notes and start a shopping list'; void 0;`);
    await sleep(100);
    await shoot(c.hud.window, 'hud-1-entry', theme);
    c.debugReset();
    await sleep(350);

    // Listening
    ev({ type: 'task.phase', taskId: task, phase: 'listening' });
    await sleep(200);
    if (want('hud-2a')) {
      const lv0 = levels(700);
      await sleep(450);
      await shoot(c.hud.window, 'hud-2a-listening-empty', theme, { screen: false });
      await lv0;
    }
    ev({ type: 'voice.partial', text: 'email the q4 report to' });
    const lv = levels(1400);
    await sleep(900);
    await shoot(c.hud.window, 'hud-2-listening', theme);
    await lv;

    // Hands-free listening
    c.debugToggled(true);
    ev({ type: 'voice.partial', text: 'email the q4 report to dana' });
    const lv2 = levels(900);
    await sleep(500);
    await shoot(c.hud.window, 'hud-3-listening-handsfree', theme, { screen: false });
    await lv2;
    c.debugToggled(false);

    // Transcribing → thinking
    ev({ type: 'task.phase', taskId: task, phase: 'transcribing' });
    await sleep(350);
    await shoot(c.hud.window, 'hud-4-transcribing', theme, { screen: false });
    ev({ type: 'voice.final', text: request });
    ev({ type: 'task.request', taskId: task, text: request });
    ev({ type: 'task.phase', taskId: task, phase: 'thinking' });
    await sleep(500);
    await shoot(c.hud.window, 'hud-5-thinking', theme);

    // Acting with steps, cursor and highlight
    const steps: [string, StepReport['outcome'], string | undefined, number][] = [
      ['open_app "com.apple.mail"', 'fastpath', undefined, 140],
      ['key cmd+n', 'ok', undefined, 90],
      ['set #12 "dana.ruiz@example.com"', 'ok', 'To', 420],
      ['set #14 "Q4 report"', 'ok', 'Subject', 380],
      ['menu "File > Attach Files…"', 'ok', undefined, 610],
      ['click "Q4 Report.pdf"', 'failed', 'Not visible; scrolling', 230],
      ['press #61', 'ok', 'Q4 Report.pdf', 510],
    ];
    ev({ type: 'task.phase', taskId: task, phase: 'acting', detail: 'Opening Mail' });
    for (const [i, [action, outcome, detail, ms]] of steps.entries()) {
      ev({ type: 'task.step', taskId: task, step: { index: i + 1, action, outcome, risk: 'local', ms, ...(detail ? { detail } : {}) } });
    }
    const p1 = at(0.3, 0.55);
    const p2 = at(0.42, 0.6);
    ev({ type: 'overlay.cursor', x: p1.x, y: p1.y });
    await sleep(100);
    ev({ type: 'overlay.highlight', rect: [p2.x - 120, p2.y - 18, 240, 36], label: 'Q4 Report.pdf', ttlMs: 8000 });
    ev({ type: 'overlay.cursor', x: p2.x, y: p2.y, label: 'Q4 Report.pdf', click: true });
    await sleep(900);
    await shoot(c.hud.window, 'hud-6-acting', theme);
    const ow = c.overlay.windows().find((w) => {
      const b = w.getBounds();
      return b.x === primary.bounds.x && b.y === primary.bounds.y;
    });
    if (ow && want('overlay')) {
      const img = await ow.webContents.capturePage({ x: p2.x - primary.bounds.x - 260, y: p2.y - primary.bounds.y - 120, width: 560, height: 260 });
      const file = path.join(dir, `overlay-cursor-${theme}.png`);
      fs.writeFileSync(file, img.toPNG());
      written.push(file);
    }
    await shootRegion('overlay-cursor', theme, { x: p2.x - 260, y: p2.y - 120, width: 560, height: 260 });

    // Confirm: irreversible
    const confirm: ConfirmRequest = {
      confirmId: `c1-${theme}`,
      taskId: task,
      risk: 'irreversible',
      title: 'Send email to Dana Ruiz',
      facts: [
        { label: 'To', value: 'Dana Ruiz <dana.ruiz@example.com>' },
        { label: 'Subject', value: 'Q4 report' },
        { label: 'Attachment', value: 'Q4 Report.pdf · 2.4 MB' },
      ],
      request,
      verb: 'send',
      countdownSec: null,
      app: { pid: 0, bundleId: 'com.apple.mail', name: 'Mail', active: true, hidden: false },
    };
    ev({ type: 'confirm.request', confirm });
    await sleep(700);
    await shoot(c.card.window, 'confirm-irreversible', theme);
    await shoot(c.hud.window, 'hud-7-confirming', theme, { screen: false });
    if (want('stack')) {
      const hb = c.hud.window!.getBounds();
      const cb = c.card.window!.getBounds();
      await shootRegion('stack-hud-confirm', theme, { x: hb.x - 30, y: hb.y - 30, width: hb.width + 60, height: cb.y + cb.height - hb.y + 60 });
    }
    ev({ type: 'confirm.closed', confirmId: confirm.confirmId, approved: true, reason: 'user' });
    await sleep(400);

    // Confirm: notable with countdown
    const notable: ConfirmRequest = {
      confirmId: `c2-${theme}`,
      taskId: task,
      risk: 'notable',
      title: 'Rename 24 photos by date',
      facts: [
        { label: 'Folder', value: '~/Pictures/Trip' },
        { label: 'Files', value: '24 photos' },
        { label: 'New names', value: 'trip-2026-08-03-01.heic …' },
      ],
      request: 'Rename the photos in my trip folder by date',
      verb: 'rename',
      countdownSec: 8,
      app: { pid: 0, bundleId: 'com.apple.finder', name: 'Finder', active: true, hidden: false },
    };
    ev({ type: 'confirm.request', confirm: notable });
    await sleep(2200);
    await shoot(c.card.window, 'confirm-notable', theme);
    ev({ type: 'confirm.closed', confirmId: notable.confirmId, approved: true, reason: 'countdown' });
    await sleep(300);

    // Paused
    ev({ type: 'task.phase', taskId: task, phase: 'paused', detail: 'You moved the mouse' });
    await sleep(400);
    await shoot(c.hud.window, 'hud-8-paused', theme);

    // Asking
    ev({ type: 'task.phase', taskId: task, phase: 'acting' });
    ev({ type: 'task.ask', taskId: task, question: 'Which Dana: Dana Ruiz or Dana Lee?' });
    await sleep(500);
    await shoot(c.hud.window, 'hud-9-asking', theme);

    // Done
    ev({ type: 'task.done', taskId: task, ok: true, summary: 'Sent the Q4 report to Dana Ruiz.', steps: 8, elapsedMs: 9400 });
    await sleep(600);
    await shoot(c.hud.window, 'hud-10-done', theme);
    if (want('hud-10b')) {
      await c.hud.window?.webContents.executeJavaScript(`document.querySelector('.footer .linkish')?.click(); void 0;`);
      await sleep(400);
      await shoot(c.hud.window, 'hud-10b-done-steps', theme, { screen: false });
    }

    // The same pills while Wayward can hear without the name: the waveform stays up.
    if (want('hud-13')) {
      const t3 = `${task}-hear`;
      c.debugHearing(true);
      ev({ type: 'task.request', taskId: t3, text: request });
      ev({ type: 'task.phase', taskId: t3, phase: 'acting' });
      ev({ type: 'task.ask', taskId: t3, question: 'Which Dana: Dana Ruiz or Dana Lee?' });
      const lv3 = levels(900);
      await sleep(600);
      await shoot(c.hud.window, 'hud-13a-asking-hearing', theme, { screen: false });
      await lv3;
      ev({ type: 'task.done', taskId: t3, ok: true, summary: 'Sent the Q4 report to Dana Ruiz.', steps: 8, elapsedMs: 9400 });
      const lv4 = levels(900);
      await sleep(600);
      await shoot(c.hud.window, 'hud-13b-done-hearing', theme, { screen: false });
      await lv4;
      c.debugHearing(false);
    }

    // Failed
    const t2 = `${task}-fail`;
    ev({ type: 'task.request', taskId: t2, text: 'Export this page as a PDF' });
    ev({ type: 'task.phase', taskId: t2, phase: 'acting' });
    ev({ type: 'task.step', taskId: t2, step: { index: 1, action: 'key cmd+p', outcome: 'ok', risk: 'local', ms: 110 } });
    ev({ type: 'task.step', taskId: t2, step: { index: 2, action: 'click "PDF dropdown"', outcome: 'failed', risk: 'local', ms: 420, detail: 'No PDF menu in this dialog' } });
    ev({ type: 'task.done', taskId: t2, ok: false, summary: 'This app’s print dialog has no Save as PDF option, so I stopped. Try File › Export instead.', steps: 2, elapsedMs: 3100 });
    await sleep(600);
    await shoot(c.hud.window, 'hud-11-failed', theme);

    // A task that failed for a missing permission: the fix stays up
    if (want('hud-12b')) {
      c.debugPermissionError();
      await sleep(500);
      await shoot(c.hud.window, 'hud-12b-permission', theme, { screen: false });
    }

    // Error
    c.debugError('Wayward’s engine keeps crashing', 'It stopped 8 times in a few minutes. Open the logs, then restart it.');
    await sleep(500);
    await shoot(c.hud.window, 'hud-12-error', theme);
    c.debugReset();
    await sleep(300);

    // Onboarding
    if (want('onboarding')) {
      const win = c.panels.openOnboarding(0);
      await sleep(900);
      for (let i = 0; i < 7; i++) {
        push(win, { kind: 'onboarding-step', step: i });
        if (i === 2 && theme === themes[0]) c.send({ type: 'models.prepare' });
        await sleep(i === 2 ? 1300 : 600);
        await shoot(win, `onboarding-${i + 1}`, theme);
      }
      win.destroy();
      await sleep(200);
    }

    // Settings
    if (want('settings')) {
      const win = c.panels.openSettings('general');
      await sleep(900);
      for (const section of ['general', 'voice', 'privacy', 'shortcuts', 'models', 'permissions']) {
        push(win, { kind: 'settings-section', section });
        await sleep(700);
        await shoot(win, `settings-${section}`, theme);
      }
      win.destroy();
      await sleep(200);
    }

    // Sandbox
    if (want('sandbox')) {
      const win = c.panels.openSandbox();
      await sleep(800);
      await shoot(win, 'sandbox', theme);
      win.destroy();
    }
  }
  nativeTheme.themeSource = 'system';
  fs.writeFileSync(path.join(dir, 'index.txt'), `${written.join('\n')}\n`);
  log.info(`wrote ${written.length} snapshots to ${dir}`);
}
