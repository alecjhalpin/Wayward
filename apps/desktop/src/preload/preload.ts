/**
 * The one preload for every Kelpie window. Exposes `window.kelpie` with three
 * fixed channels (and the app's language, read once at load); renderers never see ipcRenderer itself.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

import type { UiLanguage } from '../shared/i18n.ts';
import type { KelpieBridge, Push, UiCommand, UiRequest } from '../shared/ipc.ts';

const CH_PUSH = 'kelpie:push';
const CH_SEND = 'kelpie:send';
const CH_INVOKE = 'kelpie:invoke';
const CH_LANGUAGE = 'kelpie:language';

function language(): UiLanguage {
  try {
    return ipcRenderer.sendSync(CH_LANGUAGE) as UiLanguage;
  } catch {
    return { lang: 'en', dir: 'ltr', messages: {} };
  }
}

const bridge: KelpieBridge = {
  send(cmd: UiCommand) {
    ipcRenderer.send(CH_SEND, cmd);
  },
  invoke(req: UiRequest) {
    return ipcRenderer.invoke(CH_INVOKE, req);
  },
  on(listener: (push: Push) => void) {
    const wrapped = (_event: IpcRendererEvent, push: Push) => listener(push);
    ipcRenderer.on(CH_PUSH, wrapped);
    return () => {
      ipcRenderer.removeListener(CH_PUSH, wrapped);
    };
  },
  platform: process.platform,
  language: language(),
};

contextBridge.exposeInMainWorld('kelpie', bridge);
