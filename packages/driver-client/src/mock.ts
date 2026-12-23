// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * In-memory driver for tests and CI: a scriptable fake desktop.
 *
 * Each fake app has one window with a flat list of nodes (parent links give the
 * tree). Tests attach behaviors (`onPress`, `onKeys`, …) that mutate the scene,
 * and assert on `calls`.
 */

import { EventEmitter } from 'node:events';
import type {
  AppInfo,
  AXNode,
  DriverEvents,
  DriverMethodName,
  Params,
  Permissions,
  Result,
  ScriptInfo,
  Snapshot,
  WindowInfo,
} from '@wayward/protocol';
import { DriverError, type Driver } from './client.ts';

export interface MockNode extends Partial<AXNode> {
  id: number;
  role: string;
  /** The AX press reports success but does nothing; only a click (ax.perform click: true) works. */
  ignoresAXPress?: boolean;
}

export interface MockApp {
  info: AppInfo;
  window: Omit<WindowInfo, 'frame'> & { frame?: WindowInfo['frame'] };
  nodes: MockNode[];
  focusedId?: number | null;
  /** Called on ax.perform / click at the node. Return false to simulate "no effect". */
  onPress?: (node: MockNode, scene: MockDriver) => void | boolean;
  /** Called on ax.perform with an action other than Press (ShowMenu, ScrollToVisible…). */
  onAction?: (node: MockNode, action: string, scene: MockDriver) => void;
  /** Called on ax.scroll of a node. */
  onScroll?: (node: MockNode, direction: string, scene: MockDriver) => void;
  onSetValue?: (node: MockNode, value: string, scene: MockDriver) => void;
  onKeys?: (combo: string, scene: MockDriver) => void;
  onType?: (text: string, scene: MockDriver) => void;
  /** Return true when the app has this menu item; other paths fail as not_found, like the real driver. */
  onMenu?: (path: string[], scene: MockDriver) => boolean | void;
  /** Menu items by their ⌘ key equivalent (lower-case key → title), for ax.menuShortcut. Pressing one calls onMenu([title]). */
  menuShortcuts?: Record<string, string>;
}

export const MOCK_SCRIPTS: ScriptInfo[] = [
  {
    id: 'finder.rename_sequence',
    summary: 'Rename the files in a folder that match a glob to a numbered sequence, keeping extensions. Returns the rename map.',
    params: [
      { name: 'folder', required: true, summary: 'Folder path (~ allowed)' },
      { name: 'pattern', required: true, summary: 'New base name without extension; {n} = 1, 2…; {nn} = 01, 02…; {nnn} = 001…; {name} = original base name. Example: trip-{nn} gives trip-01.png' },
      { name: 'filter', required: false, summary: 'Glob on file names, e.g. "Screenshot*" (default *)' },
    ],
    risk: 'notable',
  },
  { id: 'finder.reveal', summary: 'Reveal a path in Finder', params: [{ name: 'path', required: true, summary: 'Path' }], risk: 'local' },
  { id: 'system.set_volume', summary: 'Set output volume 0-100', params: [{ name: 'level', required: true, summary: '0-100' }], risk: 'local' },
  { id: 'system.dark_mode', summary: 'Dark mode on/off/toggle', params: [{ name: 'mode', required: true, summary: 'on|off|toggle' }], risk: 'notable' },
  { id: 'music.playpause', summary: 'Play or pause media', params: [], risk: 'local' },
  { id: 'shortcuts.run', summary: "Run one of the user's Shortcuts", params: [{ name: 'name', required: true, summary: 'Shortcut name' }], risk: 'notable' },
];

export class MockDriver implements Driver {
  apps = new Map<string, MockApp>();
  frontmost: string | null = null;
  calls: { method: string; params: unknown }[] = [];
  clipboard: string | null = null;
  /** What core asked the screen reader to say. */
  announced: string[] = [];
  permissions: Permissions = { accessibility: true, screenRecording: true, inputMonitoring: false };
  connected = true;
  private events = new EventEmitter();
  private snapshotCounter = 0;
  /** Methods that should fail with the given error code (one-shot unless sticky). */
  failures = new Map<string, { code: DriverError['code']; sticky?: boolean }>();

  addApp(app: MockApp): this {
    this.apps.set(app.info.bundleId, app);
    if (!this.frontmost) this.frontmost = app.info.bundleId;
    return this;
  }

  get front(): MockApp | null {
    return this.frontmost ? (this.apps.get(this.frontmost) ?? null) : null;
  }

  activate(bundleId: string): void {
    for (const app of this.apps.values()) app.info.active = app.info.bundleId === bundleId;
    this.frontmost = bundleId;
    const app = this.apps.get(bundleId);
    if (app) this.events.emit('appActivated', app.info);
  }

  node(id: number): { app: MockApp; node: MockNode } | null {
    for (const app of this.apps.values()) {
      const node = app.nodes.find((n) => n.id === id);
      if (node) return { app, node };
    }
    return null;
  }

  emit<E extends keyof DriverEvents>(event: E, data: DriverEvents[E]): void {
    this.events.emit(event, data);
  }

  private toAX(node: MockNode, app: MockApp): AXNode {
    return {
      id: node.id,
      parent: node.parent ?? null,
      depth: node.depth ?? (node.parent == null ? 1 : 2),
      role: node.role,
      subrole: node.subrole,
      label: node.label,
      value: node.secure ? undefined : node.value,
      placeholder: node.placeholder,
      ident: node.ident,
      enabled: node.enabled ?? true,
      focused: app.focusedId === node.id,
      selected: node.selected,
      checked: node.checked,
      actions: node.actions ?? (/(Button|Link|MenuItem|CheckBox|RadioButton|Row|Cell|PopUp)/.test(node.role) ? ['Press'] : []),
      // Ids wrap every 36 rows so every node stays inside the 800-pt window (ids of 40 and up fell below it).
      frame: node.frame ?? [100 + node.id * 3, 100 + (node.id % 36) * 20, 80, 20],
      fp: node.fp ?? `${node.role}:${node.label ?? ''}`,
      more: node.more,
      secure: node.secure,
      url: node.url,
    };
  }

  snapshot(): Snapshot {
    const app = this.front;
    if (!app) throw new DriverError('not_found', 'no frontmost app', 'ax.snapshot');
    return {
      snapshotId: ++this.snapshotCounter,
      app: { ...app.info },
      window: { frame: [0, 25, 1440, 875], ...app.window } as WindowInfo,
      focusedId: app.focusedId ?? null,
      nodes: app.nodes.map((n) => this.toAX(n, app)),
      truncated: false,
      elapsedMs: 3,
    };
  }

  async call<M extends DriverMethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    this.calls.push({ method, params });
    const failure = this.failures.get(method);
    if (failure) {
      if (!failure.sticky) this.failures.delete(method);
      throw new DriverError(failure.code, `mock failure for ${method}`, method);
    }
    const p = params as any;
    const r = (value: unknown) => value as Result<M>;
    switch (method) {
      case 'hello':
        return r({ protocol: 1, version: 'mock', pid: 1, permissions: this.permissions, system: { chip: 'Apple M2', memBytes: 24 * 2 ** 30, osVersion: '15.0', cpuCores: 8 } });
      case 'permissions.status':
        return r(this.permissions);
      case 'system.info':
        return r({ chip: 'Apple M2', memBytes: 24 * 2 ** 30, osVersion: '15.0', cpuCores: 8 });
      case 'apps.list':
        return r([...this.apps.values()].map((a) => a.info));
      case 'apps.frontmost':
        return r(this.front?.info ?? null);
      case 'apps.activate':
      case 'apps.open': {
        const bundleId: string = p.bundleId;
        if (!this.apps.has(bundleId)) {
          if (method === 'apps.activate') throw new DriverError('not_found', `no app ${bundleId}`, method);
          this.addApp({ info: { pid: 1000 + this.apps.size, bundleId, name: bundleId.split('.').pop() ?? bundleId, active: false, hidden: false }, window: { title: 'Untitled' }, nodes: [] });
        }
        this.activate(bundleId);
        return r(method === 'apps.open' ? this.apps.get(bundleId)!.info : { ok: true });
      }
      case 'apps.openURL':
        return r({ ok: true });
      case 'ax.snapshot':
        return r(this.snapshot());
      case 'ax.find': {
        const app = this.front;
        const q = String(p.query).toLowerCase();
        const nodes = (app?.nodes ?? [])
          .filter((n) => `${n.label ?? ''} ${n.value ?? ''} ${n.placeholder ?? ''}`.toLowerCase().includes(q))
          .slice(0, p.maxResults ?? 8)
          .map((n) => this.toAX(n, app!));
        return r({ nodes, elapsedMs: 2 });
      }
      case 'ax.elementAt': {
        const app = this.front;
        const hit = app?.nodes.find((n) => {
          const [x, y, w, h] = this.toAX(n, app).frame;
          return p.x >= x && p.x <= x + w && p.y >= y && p.y <= y + h;
        });
        return r({ node: hit && app ? this.toAX(hit, app) : null, app: app?.info ?? null });
      }
      case 'ax.perform': {
        const found = this.node(p.id);
        if (!found) throw new DriverError('stale', `#${p.id} is gone`, method);
        if (p.fp && this.toAX(found.node, found.app).fp !== p.fp) throw new DriverError('stale', `#${p.id} changed`, method);
        if (p.action && p.action !== 'Press') {
          found.app.onAction?.(found.node, p.action, this);
          return r({ ok: true, method: 'ax' });
        }
        if (found.node.ignoresAXPress && !p.click) return r({ ok: true, method: 'ax' });
        const effect = found.app.onPress?.(found.node, this);
        if (effect === false) throw new DriverError('failed', 'no effect', method);
        return r({ ok: true, method: p.click ? 'click' : 'ax' });
      }
      case 'ax.setValue': {
        const found = this.node(p.id);
        if (!found) throw new DriverError('stale', `#${p.id} is gone`, method);
        if (found.node.secure) throw new DriverError('secure_input', 'secure field', method);
        found.node.value = p.value;
        found.app.focusedId = found.node.id;
        found.app.onSetValue?.(found.node, p.value, this);
        return r({ ok: true, method: 'ax' });
      }
      case 'ax.focus': {
        const found = this.node(p.id);
        if (!found) throw new DriverError('stale', `#${p.id} is gone`, method);
        found.app.focusedId = found.node.id;
        return r({ ok: true });
      }
      case 'ax.select':
      case 'ax.showMenu':
      case 'ax.scroll': {
        const found = this.node(p.id);
        if (!found) throw new DriverError('stale', `#${p.id} is gone`, method);
        found.app.onScroll?.(found.node, p.direction, this);
        return r({ ok: true });
      }
      case 'ax.menu': {
        const handled = this.front?.onMenu?.(p.path, this) === true;
        const common = /^(file > (new|open|save|close|print)|edit > (undo|redo|cut|copy|paste|select all|find)|view > |window > )/i.test(p.path.join(' > '));
        if (!handled && !common) throw new DriverError('not_found', `no menu item ${p.path.join(' > ')} in ${this.front?.info.name}`, method);
        return r({ ok: true });
      }
      case 'ax.menuShortcut': {
        const title = this.front?.menuShortcuts?.[p.key.toLowerCase()];
        if (!title) throw new DriverError('not_found', `no menu item uses ⌘${p.key.toUpperCase()}`, method);
        this.front?.onMenu?.([title], this);
        return r({ ok: true, title });
      }
      case 'input.keys':
        this.front?.onKeys?.(p.combo, this);
        return r({ ok: true });
      case 'input.type': {
        const app = this.front;
        const focused = app?.nodes.find((n) => n.id === app.focusedId);
        if (focused?.secure) throw new DriverError('secure_input', 'secure field', method);
        if (focused) focused.value = `${focused.value ?? ''}${p.text}`;
        app?.onType?.(p.text, this);
        return r({ ok: true, method: 'keys' });
      }
      case 'input.click':
      case 'input.move':
      case 'input.drag':
      case 'input.scroll':
        return r({ ok: true });
      case 'screen.displays':
        return r([{ id: 1, frame: [0, 0, 1440, 900], scale: 2, main: true }]);
      case 'screen.capture':
        return r({ jpegBase64: '/9j/', width: 1, height: 1, region: [0, 0, 1, 1] });
      case 'screen.settle':
        return r({ settled: true, elapsedMs: 1 });
      case 'hotkeys.register':
      case 'hotkeys.unregister':
      case 'task.begin':
      case 'task.end':
        return r({ ok: true });
      case 'clipboard.get':
        return r({ text: this.clipboard });
      case 'clipboard.set':
        this.clipboard = p.text;
        return r({ ok: true });
      case 'script.list':
        return r(MOCK_SCRIPTS);
      case 'script.run':
        return r({ ok: true, output: '{}' });
      case 'secure.status':
        return r({ secureInput: false, pid: null });
      case 'a11y.announce':
        this.announced.push(p.text);
        return r({ ok: true });
      default:
        throw new DriverError('bad_request', `mock does not implement ${method}`, method);
    }
  }

  on<E extends keyof DriverEvents>(event: E, handler: (data: DriverEvents[E]) => void): () => void {
    this.events.on(event, handler);
    return () => this.events.off(event, handler);
  }

  onDisconnect(handler: (reason: string) => void): () => void {
    this.events.on('__disconnect', handler);
    return () => this.events.off('__disconnect', handler);
  }

  close(): void {
    this.connected = false;
    this.events.emit('__disconnect', 'closed');
  }
}
