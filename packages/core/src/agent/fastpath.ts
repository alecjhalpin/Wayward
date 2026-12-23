// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Fast paths (PLAN §3.4.6): requests that map to actions with no LLM call.
 * Every fast-path action still goes through the safety classifier.
 */

import type { Action } from '../dsl/actions.ts';
import { currentOS } from '../platform.ts';

export interface FastPath {
  name: string;
  actions: Action[];
  summary: string;
}

const strip = (s: string) => s.trim().replace(/[.!?]+$/, '').trim();

/** Bundle ids look like domains backwards: com.apple.Safari. */
const REVERSE_DNS = /^(com|org|net|io|dev|app|us|co|ru|de|uk|company|md|notion)\.[a-z0-9-]+\.[A-Za-z0-9.-]+$/;
const DOMAIN = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(\/\S*)?$/i;

export function matchFastPath(request: string): FastPath | null {
  const text = strip(request).replace(/^(?:please|hey wayward,?|wayward,?)\s+/i, '');
  let m: RegExpExecArray | null;

  if ((m = /^(?:go to|open|visit|browse to)\s+(\S+)$/i.exec(text)) && DOMAIN.test(m[1]) && !REVERSE_DNS.test(m[1])) {
    const url = /^https?:/i.test(m[1]) ? m[1] : `https://${m[1]}`;
    return { name: 'open_url', actions: [{ kind: 'open_url', url }], summary: `Opened ${m[1]}` };
  }
  if ((m = /^(?:search (?:the web |google |online )?for|google|look up)\s+(.+)$/i.exec(text))) {
    const q = encodeURIComponent(m[1]);
    return { name: 'web_search', actions: [{ kind: 'open_url', url: `https://duckduckgo.com/?q=${q}` }], summary: `Searched the web for ${m[1]}` };
  }
  if ((m = /^(?:open|launch|start|switch to|go to|show)\s+(?:the\s+)?(?:app\s+)?([\p{L}\p{N} .&'-]{2,40}?)(?:\s+app)?$/iu.exec(text))) {
    const app = m[1].trim();
    if (!/\b(and|then|with|to|in|on|my|the|a|file|folder|window|tab)\b/i.test(app)) {
      return { name: 'open_app', actions: [{ kind: 'open_app', app }], summary: `Opened ${app}` };
    }
  }
  // Windows: the vetted script library and Apple Shortcuts are macOS-only for now; the pilot handles these.
  if (currentOS() === 'win32') {
    if (/^(?:screenshot|take a screenshot)$/i.test(text)) {
      return { name: 'screenshot', actions: [{ kind: 'key', combo: 'win+printscreen', repeat: 1 }], summary: 'Took a screenshot' };
    }
    return null;
  }
  if ((m = /^(?:set (?:the )?volume to|volume)\s+(\d{1,3})\s*%?$/i.exec(text))) {
    const level = String(Math.min(100, Number(m[1])));
    return { name: 'volume', actions: [{ kind: 'script', id: 'system.set_volume', params: { level } }], summary: `Set the volume to ${level}%` };
  }
  if (/^(?:mute|mute (?:the )?(?:sound|volume|audio))$/i.test(text)) {
    return { name: 'mute', actions: [{ kind: 'script', id: 'system.set_volume', params: { level: '0' } }], summary: 'Muted the sound' };
  }
  if (/^(?:play|pause|resume|play music|pause music|pause the music|resume music|play\/pause)$/i.test(text)) {
    return { name: 'playpause', actions: [{ kind: 'script', id: 'music.playpause', params: {} }], summary: 'Toggled playback' };
  }
  if (/^(?:next|skip|next (?:song|track)|skip (?:this )?(?:song|track))$/i.test(text)) {
    return { name: 'next', actions: [{ kind: 'script', id: 'music.next', params: {} }], summary: 'Skipped to the next track' };
  }
  if ((m = /^(?:turn |switch )?(?:on|off|toggle)?\s*dark mode\s*(on|off)?$/i.exec(text)) || (m = /^(?:turn|switch) (on|off) dark mode$/i.exec(text))) {
    const word = (/\b(on|off|toggle)\b/i.exec(text)?.[1] ?? 'toggle').toLowerCase();
    return { name: 'dark_mode', actions: [{ kind: 'script', id: 'system.dark_mode', params: { mode: word } }], summary: `Dark mode ${word === 'toggle' ? 'toggled' : word}` };
  }
  if ((m = /^(?:run|start) (?:the |my )?shortcut\s+["“]?(.+?)["”]?$/i.exec(text))) {
    return { name: 'shortcut', actions: [{ kind: 'shortcut', name: m[1] }], summary: `Ran the Shortcut ${m[1]}` };
  }
  if (/^(?:screenshot|take a screenshot)$/i.test(text)) {
    return { name: 'screenshot', actions: [{ kind: 'key', combo: 'cmd+shift+3', repeat: 1 }], summary: 'Took a screenshot' };
  }
  return null;
}
