// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Menu bar item. A template icon (voice status)
 * whose state shows idle, the microphone open for the wake word (a dot under
 * it), listening (a filled disc), working (an orbiting dot), paused and
 * needing attention, and the menu.
 *
 * The menu leads with one status line: what Wayward is doing, or the first
 * thing that's wrong with a way to fix it (shared/problems.ts). Then the few
 * things people reach for; everything else lives in Settings.
 *
 * On Windows it is a notification-area icon: the same shapes, tinted white or
 * black for the taskbar's theme (Windows has no template images), and a left
 * click opens the menu as a right click does.
 */

import fs from 'node:fs';

import { Menu, Tray, nativeImage, nativeTheme, type MenuItemConstructorOptions, type NativeImage } from 'electron';

import type { AppState, UpdateStatus } from '../shared/ipc.ts';
import { formatCombo } from '../shared/hotkeys.ts';
import { thisComputer } from '../shared/platform.ts';
import { firstProblem, type ProblemFix } from '../shared/problems.ts';
import { asset } from './paths.ts';
import { scoped } from './log.ts';
import { t } from '../shared/i18n.ts';

const log = scoped('tray');

export type TrayMode = 'idle' | 'ambient' | 'listening' | 'working' | 'paused' | 'attention';

export interface TrayActions {
  entry(): void;
  talk(): void;
  stop(): void;
  resume(): void;
  pause(): void;
  settings(): void;
  about(): void;
  quit(): void;
  setListening(on: boolean): void;
  fix(fix: ProblemFix): void;
  checkForUpdates(): void;
  restartToUpdate(): void;
  openReleaseNotes(): void;
}

/** What the menu needs beyond AppState. */
export interface TrayContext {
  task: { phase: string; request: string; step: number; now: string } | null;
  /** The microphone is open for the wake word. */
  ambient: boolean;
}

const WORK_FRAMES = 8;
const IS_WIN = process.platform === 'win32';

function load(name: string): NativeImage {
  const file = asset(`${name}Template.png`);
  if (!fs.existsSync(file)) return nativeImage.createEmpty();
  const img = nativeImage.createFromPath(file);
  if (IS_WIN) return tint(img, taskbarIsDark() ? 255 : 0);
  img.setTemplateImage(true);
  return img;
}

/** Windows 11's taskbar follows the system theme, not the app theme. */
function taskbarIsDark(): boolean {
  try {
    return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
  } catch {
    return nativeTheme.shouldUseDarkColors;
  }
}

/**
 * Recolours a black-on-transparent template image to one grey level, keeping
 * its alpha, at every scale it carries. Bitmaps are premultiplied BGRA, so the
 * colour channels are scaled by alpha.
 */
function tint(img: NativeImage, level: number): NativeImage {
  if (img.isEmpty()) return img;
  try {
    const out = nativeImage.createEmpty();
    for (const scaleFactor of img.getScaleFactors()) {
      // getSize is in points; the bitmap is in pixels (points × scale factor).
      const size = img.getSize(scaleFactor);
      const px = Buffer.from(img.toBitmap({ scaleFactor }));
      const width = Math.round(size.width * scaleFactor);
      const height = Math.round(size.height * scaleFactor);
      if (px.length !== width * height * 4) continue;
      for (let i = 0; i < px.length; i += 4) {
        const v = Math.round((level * px[i + 3]!) / 255);
        px[i] = v;
        px[i + 1] = v;
        px[i + 2] = v;
      }
      // Round-trip through PNG: addRepresentation reliably decodes encoded images.
      const png = nativeImage.createFromBitmap(px, { width, height, scaleFactor }).toPNG();
      out.addRepresentation({ scaleFactor, width, height, buffer: png });
    }
    return out.isEmpty() ? img : out;
  } catch (error) {
    log.warn('could not tint the tray icon', error);
    return img;
  }
}

export class WaywardTray {
  private tray: Tray | null = null;
  private images: Record<string, NativeImage> = {};
  private frames: NativeImage[] = [];
  private frame = 0;
  private animTimer: NodeJS.Timeout | null = null;
  private mode: TrayMode = 'idle';
  private readonly actions: TrayActions;

  constructor(actions: TrayActions) {
    this.actions = actions;
  }

  start(): void {
    this.loadImages();
    let image = this.images.idle!;
    if (image.isEmpty()) {
      log.warn('tray icons missing; using a text title');
      // Windows has no tray titles: fall back to the app icon there.
      if (IS_WIN) image = nativeImage.createFromPath(asset('icon.png')).resize({ width: 32, height: 32 });
    }
    this.tray = new Tray(image);
    if (image.isEmpty() && !IS_WIN) this.tray.setTitle('Wayward');
    this.tray.setToolTip('Wayward');
    if (process.platform === 'darwin') this.tray.setIgnoreDoubleClickEvents(true);
    if (IS_WIN) {
      // Windows convention: right click opens the menu by itself; make a left click do the same.
      this.tray.on('click', () => this.tray?.popUpContextMenu());
      // The taskbar's theme changed: re-tint for it.
      nativeTheme.on('updated', () => {
        if (!this.tray) return;
        this.loadImages();
        const mode = this.mode;
        this.mode = 'idle';
        const idle = this.images.idle;
        if (idle && !idle.isEmpty()) this.tray.setImage(idle);
        this.setMode(mode);
      });
    }
  }

  private loadImages(): void {
    this.images = {
      idle: load('tray-idle'),
      ambient: load('tray-ambient'),
      listening: load('tray-listening'),
      paused: load('tray-paused'),
      attention: load('tray-attention'),
    };
    this.frames = Array.from({ length: WORK_FRAMES }, (_, i) => load(`tray-working-${i}`));
  }

  setMode(mode: TrayMode): void {
    if (!this.tray || mode === this.mode) return;
    this.mode = mode;
    if (this.animTimer) {
      clearInterval(this.animTimer);
      this.animTimer = null;
    }
    if (mode === 'working' && this.frames.every((f) => !f.isEmpty())) {
      this.animTimer = setInterval(() => {
        this.frame = (this.frame + 1) % this.frames.length;
        this.tray?.setImage(this.frames[this.frame]!);
      }, 110);
      return;
    }
    const img = this.images[mode] ?? this.images.idle;
    if (img && !img.isEmpty()) this.tray.setImage(img);
  }

  update(state: AppState, ctx: TrayContext): void {
    if (!this.tray) return;
    const task = ctx.task && ctx.task.phase !== 'idle' ? ctx.task : null;
    const paused = task?.phase === 'paused';
    const combo = (c: string) => `\t${formatCombo(c)}`;
    const problem = task ? null : firstProblem(state);

    const head: MenuItemConstructorOptions[] = [];
    if (task) {
      const sub = paused
        ? t('Paused while you work')
        : task.phase === 'confirming'
          ? t('Waiting for your OK')
          : task.step > 0
            ? t('Step {0} · {1}', task.step, task.now)
            : t('Working out what to do…');
      head.push(...line(truncate(task.request || t('Working'), 40), truncate(sub, 46)));
    } else if (problem) {
      head.push(...line(problem.title, problem.detail), { label: problem.fixLabel, click: () => this.actions.fix(problem.fix) });
    } else {
      head.push(...line(...this.idleLine(state, ctx.ambient)));
    }

    const listen: MenuItemConstructorOptions = {
      label: t('Always Listening'),
      type: 'checkbox',
      checked: state.settings.alwaysListening,
      toolTip: t('Keep the microphone on so you can just say “{0}”. Speech stays on {1}.', truncate(state.settings.wakeWord, 24), thisComputer()),
      click: (item) => this.actions.setListening(item.checked),
    };
    const updates = this.updateItems(state.update).filter(() => !task || state.update.state === 'ready' || state.update.state === 'downloading');

    const template: MenuItemConstructorOptions[] = [
      ...head,
      { type: 'separator' },
      ...(task
        ? [
            { label: t('Stop') + combo(state.settings.stopHotkey), click: () => this.actions.stop() },
            paused
              ? { label: t('Resume') + combo(state.settings.pushToTalk), click: () => this.actions.resume() }
              : { label: t('Pause'), ...sub(t('Moving the mouse or typing also pauses')), toolTip: t('Moving the mouse or typing also pauses Wayward.'), click: () => this.actions.pause() },
            { type: 'separator' },
          ] as MenuItemConstructorOptions[]
        : []),
      { label: t('Do Something…') + combo(state.prefs.entryHotkey), click: () => this.actions.entry() },
      ...(task ? [] : [{ label: t('Talk to Wayward') + combo(state.settings.pushToTalk), click: () => this.actions.talk() } as MenuItemConstructorOptions]),
      { type: 'separator' },
      listen,
      { type: 'separator' },
      { label: t('Settings…'), ...(IS_WIN ? {} : { accelerator: 'Command+,' }), click: () => this.actions.settings() },
      ...updates,
      { label: t('About Wayward'), click: () => this.actions.about() },
      { type: 'separator' },
      { label: t('Quit Wayward'), ...(IS_WIN ? {} : { accelerator: 'Command+Q' }), click: () => this.actions.quit() },
    ];
    this.tray.setContextMenu(Menu.buildFromTemplate(template));
    this.tray.setToolTip(task ? t('Wayward: {0}', task.request || 'working') : problem ? t('Wayward: {0}', problem.title) : t('Wayward'));
  }

  /** The status line when nothing is wrong and no task runs. */
  private idleLine(state: AppState, ambient: boolean): [string, string] {
    const core = state.core.state;
    if (core === 'starting') return [t('Wayward is starting…'), ''];
    if (core === 'restarting') return [t('Restarting Wayward’s engine…'), ''];
    if (core === 'mock') return [t('Wayward is in demo mode'), t('Nothing you ask is done for real')];
    const downloading = state.status?.models.find((m) => m.state === 'downloading');
    if (downloading) return [t('Getting Wayward’s models ready…'), downloading.detail ?? downloading.name];
    if (ambient) return [t('Listening for “{0}”', truncate(state.settings.wakeWord, 24)), t('Speech stays on {0}', thisComputer())];
    return [t('Wayward is ready'), t('The microphone is off until you talk to Wayward')];
  }

  /** Check for Updates…, or where an update stands, and Restart to Update once it's ready. */
  private updateItems(u: UpdateStatus): MenuItemConstructorOptions[] {
    const check: MenuItemConstructorOptions = { label: t('Check for Updates…'), click: () => this.actions.checkForUpdates() };
    switch (u.state) {
      case 'unsupported':
        return [{ ...check, toolTip: t('This copy of Wayward can’t update itself.') }];
      case 'checking':
        return [{ label: t('Checking for Updates…'), enabled: false }];
      case 'downloading':
        return [{ label: u.percent ? t('Downloading Wayward {0} ({1}%)', u.version ?? '', u.percent) : t('Downloading Wayward {0}…', u.version ?? ''), enabled: false }];
      case 'ready':
        return [
          u.installQueued
            ? { label: t('Restart to Update When This Task Ends'), type: 'checkbox', checked: true, toolTip: t('Click to cancel.'), click: () => this.actions.restartToUpdate() }
            : { label: t('Restart to Update to {0}', u.version), click: () => this.actions.restartToUpdate() },
          { label: t('What’s New in {0}…', u.version), click: () => this.actions.openReleaseNotes() },
        ];
      case 'error':
        return [{ ...check, toolTip: u.error ?? undefined }];
      default:
        return [check];
    }
  }

  destroy(): void {
    if (this.animTimer) clearInterval(this.animTimer);
    this.tray?.destroy();
    this.tray = null;
  }
}

/**
 * A status line: a title with a second, smaller line. macOS 14.4+ shows a
 * menu item's sublabel under it; Windows has none, so the detail gets a row.
 */
function line(title: string, detail: string): MenuItemConstructorOptions[] {
  if (!detail) return [{ label: title, enabled: false }];
  if (IS_WIN) return [{ label: title, enabled: false }, { label: detail, enabled: false }];
  return [{ label: title, sublabel: detail, enabled: false }];
}

function sub(detail: string): Pick<MenuItemConstructorOptions, 'sublabel'> {
  return IS_WIN ? {} : { sublabel: detail };
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
