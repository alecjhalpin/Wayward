// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * The always-on listener: turns a continuous stream of VAD utterances into
 * commands.
 *
 *   ambient    the mic is on; each utterance is checked for the wake word and
 *              otherwise dropped (only its first moments are decoded live)
 *   addressed  the user said the name, pressed the talk hotkey, or is
 *              answering a question Wayward asked; utterances are collected
 *              into the command until a natural pause sends it
 *   conversation  after a command: the next thing said is the next command,
 *              no name needed, until "stop listening" or a quiet minute
 *              (counted from when Wayward is done working and talking)
 *   off        no stream (always-listening is off and no hotkey session)
 *
 * Who is talking: with a speaker model, each final carries a voiceprint. The
 * user's own voice is learned from commands they give by name or hotkey; in a
 * conversation or an answer (no name needed), an utterance in someone else's
 * voice is dropped, so people talking nearby don't steer or approve anything.
 * The name and the hotkey work for anyone, and so does "stop".
 *
 * "Stop" while Wayward is busy acts on the live words, not the final: the
 * final can wait for someone else to stop talking (one VAD utterance lasts up
 * to 20 s). While busy, partials keep decoding the latest moments of long
 * utterances ('tail'), so "stop, stop" said over a TV is still heard at once.
 *
 * A pause is the VAD closing an utterance (~0.45 s of silence) plus
 * `endpointMs` more without new speech; longer when the command so far
 * sounds unfinished ("email Dana that"). New speech during the wait cancels
 * it. Each pause also tells core the command so far (`onPause`), so it can
 * start the first model turn before the user is done (speculation); the
 * command itself is only acted on once sent.
 *
 * Pure apart from timers and the handle it opens, so tests drive it with
 * fakes and mock timers.
 */

import { clearlyNotWake, controlWord, hasStopWord, liveStop, matchWake, soundsUnfinished, stopPair } from './wake.ts';

export type ListenEventIn =
  | { type: 'speech'; utterance: number; t0: number }
  | { type: 'partial'; utterance: number; text: string; tail?: boolean }
  | { type: 'final'; utterance: number; text: string; t0: number; t1: number; voice?: Float32Array; focused?: boolean }
  | { type: 'level'; rms: number }
  | { type: 'error'; message: string };

export interface ListenHandleLike {
  accept(pcm: Int16Array): void;
  setPartials?(mode: PartialMode): void;
  stop(): Promise<string>;
  cancel(): void;
}

export type PartialMode = 'all' | 'head' | 'tail';
export type VoiceVerdict = 'user' | 'other' | 'unknown';
export type Via = 'wake' | 'hotkey' | 'answer' | 'conversation';
export type ListenerState = 'off' | 'ambient' | 'conversation' | 'addressed';

export interface CommandInfo {
  via: Via;
  /** performance.now() when Wayward was addressed. */
  addressedAt: number;
}

export interface ListenerDeps {
  open(onEvent: (e: ListenEventIn) => void): ListenHandleLike;
  wakeWord(): string;
  /** Wayward is speaking right now: speech starting now is its own voice. */
  selfSpeaking(): boolean;
  /** A task asked the user something: speech answers it without the name. */
  expectingAnswer(): boolean;
  /** Wayward is working or talking: the conversation's quiet clock waits. */
  busy(): boolean;
  onState(state: ListenerState, via?: Via): void;
  onPartial(text: string): void;
  onLevel(rms: number): void;
  /** Just addressed: a good moment to look at the screen and warm the model. */
  onWarm(): void;
  /** A pause with a command so far: speculate on it. */
  onPause(text: string): void;
  /** The live words of the command (a partial decode): speculate when free. */
  onDraft?(text: string): void;
  /** An utterance that began while Wayward talked: is it Wayward's own voice? */
  isEcho?(text: string): boolean;
  /** The user talked over Wayward (not an echo): stop talking. */
  onBargeIn?(): void;
  /** A reply that settles what Wayward is waiting for ("yes", "cancel"): send at once. `final` is false for live words. */
  decisive?(text: string, final: boolean): boolean;
  /** A task is running and not waiting on the user: a pause may be shorter (more words steer it). */
  taskRunning?(): boolean;
  /** Speech resumed after a pause: speculation on the old text is stale. */
  onResume(): void;
  onCommand(text: string, info: CommandInfo): void;
  /** "Stop" heard while busy: stop the task, the confirm and the voice now. Without it, "stop" goes to onCommand. */
  onStop?(): void;
  /** Whose voice is this voiceprint: the user's, someone else's, or can't tell. */
  voiceOf?(voice: Float32Array): VoiceVerdict;
  /** Voiceprints of a command the user gave; `strong` when it came by hotkey or name. */
  enroll?(voices: Float32Array[], strong: boolean): void;
  log(level: 'debug' | 'info' | 'warn', message: string): void;
}

export const TIMING = {
  /** Extra silence after the VAD closes an utterance before sending. */
  endpointMs: 550,
  /** ...when it is a finished sentence of three words or more, or steers a running task. */
  completeMs: 200,
  /** The same when the command sounds unfinished. */
  unfinishedMs: 1300,
  /** After just the name ("Wayward?"), how long to wait for the command. */
  wakeOnlyMs: 6000,
  /** After the hotkey, how long to wait for any speech. */
  hotkeyQuietMs: 8000,
  /** Longest command; sent when reached. */
  maxAddressedMs: 60_000,
  /** A conversation ends after this long with nobody talking and Wayward idle. */
  conversationMs: 60_000,
  /** Wayward's echo can't outlast its voice by more than this (room, mic latency). */
  echoTailMs: 400,
  /** Reopen the ambient stream this often (bounds per-listen state). */
  rotateMs: 5 * 60_000,
};

interface Addressed {
  via: Via;
  at: number;
  /** Utterances at or after this one belong to the command. */
  fromUtt: number;
  wakeUtt: number | null;
  parts: Map<number, string>;
}

export class VoiceListener {
  private deps: ListenerDeps;
  private handle: ListenHandleLike | null = null;
  private mode: 'off' | 'ambient' | 'session' = 'off';
  private addressed: Addressed | null = null;
  private ignored = new Set<number>();
  /** Utterances that began while Wayward talked: kept until the final shows whether it was Wayward. */
  private overSelf = new Set<number>();
  /** Utterances over Wayward's voice taken as an answer from their live words; their final is checked again. */
  private readonly earlyBarge = new Set<number>();
  private notWake = new Set<number>();
  /** Utterances already acted on as "stop" (from their live words): their final does nothing more. */
  private stopped = new Set<number>();
  /** Voiceprints of recent utterances, by utterance. */
  private voices = new Map<number, Float32Array>();
  private partialMode: PartialMode | null = null;
  /** Audio fed to this listen, in ms (the clock of finals' t0/t1). */
  private fedMs = 0;
  /** Up to where in that audio Wayward was talking. */
  private selfUntilMs = -Infinity;
  private openUtt: number | null = null;
  private lastUtt = -1;
  private openedAt = 0;
  private endpointTimer: NodeJS.Timeout | null = null;
  private quietTimer: NodeJS.Timeout | null = null;
  private maxTimer: NodeJS.Timeout | null = null;
  private convTimer: NodeJS.Timeout | null = null;
  private conversing = false;

  constructor(deps: ListenerDeps) {
    this.deps = deps;
  }

  /** How the command being spoken began, while addressed. */
  get addressedVia(): Via | null {
    return this.addressed?.via ?? null;
  }

  get state(): ListenerState {
    if (this.mode === 'off') return 'off';
    if (this.addressed) return 'addressed';
    return this.conversing ? 'conversation' : 'ambient';
  }

  get ambient(): boolean {
    return this.mode === 'ambient';
  }

  /** The mic stays on; answer to the wake word. */
  startAmbient(): void {
    if (this.mode === 'ambient') return;
    if (this.mode === 'off') this.openHandle();
    this.mode = 'ambient';
    this.syncPartials();
    if (!this.addressed) this.deps.onState('ambient');
  }

  /** One command from a hotkey press with always-listening off. */
  startSession(): void {
    if (this.mode === 'off') {
      this.openHandle();
      this.mode = 'session';
    }
    this.address('hotkey');
  }

  accept(pcm: Int16Array): void {
    if (!this.handle) return;
    this.handle.accept(pcm);
    this.fedMs += pcm.length / 16;
    if (this.deps.selfSpeaking()) this.selfUntilMs = this.fedMs;
    if (this.mode === 'ambient' && !this.addressed && this.openUtt === null && performance.now() - this.openedAt > TIMING.rotateMs) this.rotate();
  }

  /** The hotkey: address now (no name needed), or send if already addressed. */
  press(): void {
    if (this.mode === 'off') this.startSession();
    else if (this.addressed) this.send();
    else this.address('hotkey');
  }

  address(via: Via): void {
    if (this.addressed || this.mode === 'off') return;
    this.addressed = { via, at: performance.now(), fromUtt: this.openUtt ?? this.lastUtt + 1, wakeUtt: null, parts: new Map() };
    this.syncPartials();
    this.deps.onState('addressed', via);
    this.deps.onWarm();
    if (via !== 'answer') this.armQuiet(via === 'hotkey' ? TIMING.hotkeyQuietMs : TIMING.wakeOnlyMs);
    this.clear('max');
    this.maxTimer = setTimeout(() => {
      this.deps.log('info', 'voice: longest command reached; sending');
      this.send();
    }, TIMING.maxAddressedMs);
  }

  /** Send what has been said so far. */
  send(): void {
    const a = this.addressed;
    if (!a) return;
    const text = this.commandText();
    // Hand the command over before announcing the state change, so the task
    // is already running when the UI hears the new state.
    this.addressed = null;
    if (controlWord(text) === 'sleep') {
      this.deps.log('info', 'voice: stop listening; waiting for the name again');
      this.conversing = false;
    } else if (text) {
      this.enrollFrom(a);
      this.deps.onCommand(text, { via: a.via, addressedAt: a.at });
      if (this.mode === 'ambient') this.conversing = true;
    } else this.deps.log('debug', 'voice: addressed but nothing said');
    this.endAddressed();
  }

  /** Drop the command being spoken (the stop hotkey); also ends a conversation. */
  cancel(): void {
    if (!this.addressed) {
      if (this.mode === 'session') this.close();
      else if (this.conversing) this.endConversation();
      return;
    }
    this.conversing = false;
    this.endAddressed();
  }

  /** Wayward finished working or talking: restart the conversation's quiet clock. */
  keepConversation(): void {
    if (this.conversing && !this.addressed) this.armConversation();
  }

  /** Back to answering only to the name. */
  endConversation(): void {
    if (!this.conversing) return;
    this.conversing = false;
    this.clear('conv');
    if (!this.addressed && this.mode === 'ambient') {
      this.syncPartials();
      this.deps.onState('ambient');
    }
  }

  /**
   * Wayward started or stopped working or talking: while busy, partials follow
   * long utterances to their latest words, so "stop" is heard in them.
   */
  syncPartials(): void {
    if (!this.handle) return;
    const mode: PartialMode = this.addressed ? 'all' : this.deps.busy() ? 'tail' : 'head';
    if (mode === this.partialMode) return;
    this.partialMode = mode;
    this.handle.setPartials?.(mode);
  }

  /** The mic is going away: send what was said, then close. */
  stop(): void {
    if (this.addressed) this.send();
    this.close();
  }

  dispose(): void {
    this.clearAll();
    this.clear('conv');
    this.conversing = false;
    this.handle?.cancel();
    this.handle = null;
    this.mode = 'off';
  }

  // ── Internals ───────────────────────────────────────────────────────────

  /** The name changed: reopen the recognizer so it is biased toward the new one. Only between utterances. */
  refreshName(): void {
    if (this.state === 'ambient' && this.handle) this.rotate();
  }

  private openHandle(): void {
    this.handle = this.deps.open((e) => this.onEvent(e));
    this.openedAt = performance.now();
    this.openUtt = null;
    this.lastUtt = -1;
    this.ignored.clear();
    this.notWake.clear();
    this.overSelf.clear();
    this.earlyBarge.clear();
    this.stopped.clear();
    this.voices.clear();
    this.partialMode = null;
    this.fedMs = 0;
    this.selfUntilMs = -Infinity;
  }

  private rotate(): void {
    const old = this.handle;
    this.openHandle();
    this.syncPartials();
    old?.cancel();
  }

  private close(): void {
    this.clearAll();
    this.clear('conv');
    this.conversing = false;
    this.handle?.cancel();
    this.handle = null;
    const was = this.mode;
    this.mode = 'off';
    if (was !== 'off') this.deps.onState('off');
  }

  private endAddressed(): void {
    this.addressed = null;
    this.clearAll();
    if (this.mode === 'session') {
      this.close();
      return;
    }
    if (this.mode === 'ambient') {
      this.syncPartials();
      if (this.openUtt !== null) this.ignored.add(this.openUtt);
      for (const u of this.voices.keys()) if (u < this.lastUtt - 8) this.voices.delete(u);
      if (this.conversing) {
        this.deps.onState('conversation');
        this.armConversation();
        return;
      }
      this.clear('conv');
      this.deps.onState('ambient');
      if (this.openUtt === null) this.rotate();
    }
  }

  private armConversation(): void {
    this.clear('conv');
    this.convTimer = setTimeout(() => {
      this.convTimer = null;
      if (!this.conversing) return;
      if (this.addressed || this.openUtt !== null || this.deps.busy()) {
        this.armConversation();
        return;
      }
      this.deps.log('info', 'voice: conversation went quiet; waiting for the name again');
      this.endConversation();
    }, TIMING.conversationMs);
  }

  private commandText(): string {
    const a = this.addressed;
    if (!a) return '';
    return [...a.parts.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([, t]) => t.trim())
      .filter(Boolean)
      .join(' ')
      .trim();
  }

  private onEvent(e: ListenEventIn): void {
    switch (e.type) {
      case 'level':
        if (this.addressed) this.deps.onLevel(e.rms);
        return;
      case 'error':
        this.deps.log('warn', `voice: ${e.message}`);
        return;
      case 'speech':
        this.lastUtt = Math.max(this.lastUtt, e.utterance);
        this.syncPartials();
        if (this.deps.selfSpeaking()) {
          // Maybe Wayward's own voice, maybe the user talking over it: the final decides.
          if (this.deps.isEcho) this.overSelf.add(e.utterance);
          else this.ignored.add(e.utterance);
          return;
        }
        this.openUtt = e.utterance;
        if (this.addressed) {
          this.clear('endpoint');
          this.clear('quiet');
          this.deps.onResume();
        } else if (this.mode !== 'off' && this.deps.expectingAnswer()) {
          this.address('answer');
          if (this.addressed) (this.addressed as Addressed).fromUtt = e.utterance;
        } else if (this.mode === 'ambient' && this.conversing) {
          // In a conversation everything said is for Wayward (during a task it steers it); the name is optional.
          this.clear('conv');
          this.address('conversation');
          const a = this.addressed as Addressed | null;
          if (a) {
            a.fromUtt = e.utterance;
            a.wakeUtt = e.utterance;
          }
        }
        return;
      case 'partial':
        if (this.liveStopHeard(e.utterance, e.text, !!e.tail) || e.tail) return;
        this.onPartialEvent(e.utterance, e.text);
        return;
      case 'final':
        if (e.voice) this.voices.set(e.utterance, e.voice);
        if (e.focused) this.deps.log('info', 'voice: another voice in the same breath; kept only yours');
        this.onFinalEvent(e.utterance, e.text, e.t1);
        return;
      default:
    }
  }

  private onPartialEvent(u: number, text: string): void {
    this.lastUtt = Math.max(this.lastUtt, u);
    if (this.overSelf.has(u)) {
      // Answering while Wayward still asks: once the words clearly aren't its own,
      // take them as the answer now so they show as they're said. The final checks again.
      if (this.addressed || this.mode === 'off' || !this.deps.expectingAnswer() || !text.trim() || !this.deps.isEcho || this.deps.isEcho(text)) return;
      this.overSelf.delete(u);
      this.earlyBarge.add(u);
      this.deps.onBargeIn?.();
      this.address('answer');
      const b = this.addressed as Addressed | null;
      if (!b) return;
      b.fromUtt = u;
    }
    if (this.ignored.has(u)) return;
    if (!this.addressed) {
      if (this.mode !== 'ambient' || this.notWake.has(u)) return;
      const m = matchWake(text, this.deps.wakeWord());
      if (m) {
        this.address('wake');
        const a = this.addressed as Addressed | null;
        if (!a) return;
        a.fromUtt = u;
        a.wakeUtt = u;
        a.parts.set(u, m.rest);
        if (m.rest) this.clear('quiet');
        this.deps.onPartial(this.commandText());
      } else if (clearlyNotWake(text, this.deps.wakeWord())) {
        this.notWake.add(u);
      }
      return;
    }
    const a = this.addressed;
    if (u < a.fromUtt) return;
    if (u === a.wakeUtt) {
      const m = matchWake(text, this.deps.wakeWord());
      if (m) a.parts.set(u, m.rest);
      else if (a.via === 'conversation') a.parts.set(u, text);
    } else {
      a.parts.set(u, text);
    }
    const draft = this.commandText();
    if (draft) this.clear('quiet');
    this.deps.onPartial(draft);
    // A clear "cancel" / "no" acts on the live words; approving waits for the final.
    if (draft && this.deps.decisive?.(draft, false)) {
      this.send();
      return;
    }
    if (draft.split(/\s+/).length >= 3) this.deps.onDraft?.(draft);
  }

  private onFinalEvent(u: number, text: string, t1 = 0): void {
    this.lastUtt = Math.max(this.lastUtt, u);
    if (this.openUtt === u) this.openUtt = null;
    if (this.stopped.delete(u)) {
      // Already stopped on its live words.
      this.ignored.delete(u);
      this.notWake.delete(u);
      this.overSelf.delete(u);
      this.earlyBarge.delete(u);
      return;
    }
    if (this.earlyBarge.delete(u) && this.addressed?.fromUtt === u && this.echoFinal(u, text, t1)) {
      // It was Wayward's own voice after all: drop it.
      this.deps.log('debug', 'voice: heard Wayward\'s own voice; dropped');
      this.endAddressed();
      return;
    }
    if (this.overSelf.delete(u)) {
      if (this.echoFinal(u, text, t1)) {
        this.deps.log('debug', `voice: heard Wayward's own voice; dropped (${text.split(/\s+/).filter(Boolean).length} words)`);
        return;
      }
      // The user talked over Wayward: treat it as if it began now.
      this.deps.onBargeIn?.();
      if (!this.addressed && this.mode !== 'off' && !controlWord(text) && (this.deps.expectingAnswer() || (this.mode === 'ambient' && this.conversing))) {
        this.address(this.deps.expectingAnswer() ? 'answer' : 'conversation');
        const a = this.addressed as Addressed | null;
        if (a) {
          a.fromUtt = u;
          if (a.via === 'conversation') a.wakeUtt = u;
        }
      }
    }
    // "Stop" works any time Wayward is busy (working, asking, talking): no name,
    // even over Wayward's own voice, from anyone, and even when it is one
    // utterance of a longer command. Stopping is always the safe direction.
    if (this.mode !== 'off' && this.deps.busy() && (controlWord(text, this.deps.wakeWord()) === 'stop' || stopPair(text, this.deps.wakeWord())) && !(this.deps.expectingAnswer() && !hasStopWord(text))) {
      this.ignored.delete(u);
      this.notWake.delete(u);
      this.stopNow(u, text);
      this.stopped.delete(u);
      return;
    }
    if (this.ignored.delete(u)) return;
    const wasNotWake = this.notWake.delete(u);
    if (!this.addressed) {
      if (this.mode !== 'ambient') return;
      // During a task in a conversation, "stop", "pause" and "stop listening" work without the name.
      if (this.conversing && controlWord(text, this.deps.wakeWord())) {
        this.address('conversation');
        const c = this.addressed as Addressed | null;
        if (c) {
          c.fromUtt = u;
          c.parts.set(u, text);
          this.send();
        }
        return;
      }
      const m = matchWake(text, this.deps.wakeWord());
      if (!m) {
        if (!wasNotWake) this.deps.log('debug', 'voice: utterance without the wake word dropped');
        return;
      }
      this.address('wake');
      const a = this.addressed as Addressed | null;
      if (!a) return;
      a.fromUtt = u;
      a.wakeUtt = u;
      a.parts.set(u, m.rest);
    } else {
      const a = this.addressed;
      if (u < a.fromUtt) return;
      if (this.someoneElse(u, a, text)) {
        // Not the user's voice, and no name: someone nearby talking, not a command.
        a.parts.delete(u);
        this.deps.log('info', 'voice: someone else\'s voice; not for Wayward');
        if (!this.commandText()) {
          this.endAddressed();
          return;
        }
      } else if (u === a.wakeUtt) {
        const m = matchWake(text, this.deps.wakeWord());
        // The final decode can lose the name the partial heard; keep what we had then.
        if (m) a.parts.set(u, m.rest);
        else if (a.via === 'conversation') a.parts.set(u, text);
      } else {
        a.parts.set(u, text);
      }
    }
    const command = this.commandText();
    this.deps.onPartial(command);
    if (!command && (this.addressed?.via === 'conversation' || this.addressed?.via === 'answer')) {
      // Noise in a conversation: nothing to send, keep the conversation.
      this.endAddressed();
      return;
    }
    if (!command) {
      // Just the name, or noise: wait a while for the actual command.
      this.armQuiet(this.addressed?.via === 'hotkey' ? TIMING.hotkeyQuietMs : TIMING.wakeOnlyMs);
      return;
    }
    this.clear('quiet');
    if (controlWord(command, this.deps.wakeWord()) || this.deps.decisive?.(command, true)) {
      this.send();
      return;
    }
    this.clear('endpoint');
    this.deps.onPause(command);
    this.endpointTimer = setTimeout(() => {
      this.endpointTimer = null;
      if (this.openUtt === null) this.send();
    }, this.endpointFor(command));
  }

  /**
   * "Stop" in the live words of an utterance while Wayward is busy: act now,
   * without waiting for the final. Only the plain word counts here ("stop",
   * "stop stop", "Wayward stop"), not the mishearings the final allows.
   */
  private liveStopHeard(u: number, text: string, tail: boolean): boolean {
    if (this.mode === 'off' || this.stopped.has(u) || !this.deps.busy()) return false;
    // Waiting on an answer, "cancel" answers no; only "stop" stops the task.
    if (this.deps.expectingAnswer() && !hasStopWord(text)) return false;
    const name = this.deps.wakeWord();
    if (!(tail ? stopPair(text, name) : liveStop(text, name) || stopPair(text, name))) return false;
    // Wayward saying "Stopped." is not the user saying stop.
    if (this.overSelf.has(u) && this.deps.isEcho?.(text)) return false;
    this.stopNow(u, text);
    return true;
  }

  private stopNow(u: number, text: string): void {
    this.stopped.add(u);
    this.deps.log('info', 'voice: stop');
    if (this.addressed) {
      // Whatever came before "stop" in this command is dropped with it: sent
      // after the stop, it would start a new task.
      this.addressed = null;
      this.endAddressed();
    }
    if (this.deps.onStop) this.deps.onStop();
    else this.deps.onCommand(text, { via: 'wake', addressedAt: performance.now() });
  }

  /**
   * Was utterance `u` (begun while Wayward talked) only Wayward's own voice?
   * Words alone can't tell when the user answers with words of the question
   * ("Safari or Chrome?" … "Chrome"); a voiceprint that is the user's can.
   */
  private echoFinal(u: number, text: string, t1: number): boolean {
    if (!text.trim()) return true;
    const voice = this.voices.get(u);
    if (voice && this.deps.voiceOf?.(voice) === 'user') return false;
    // Speech that went on well after Wayward stopped talking is not (only) its echo:
    // the user answered as the question ended, in one breath with its tail.
    if (Number.isFinite(this.selfUntilMs) && t1 > this.selfUntilMs + TIMING.echoTailMs) return false;
    return !!this.deps.isEcho?.(text);
  }

  /** Utterance `u`, in a command that needed no name, is in a voice that isn't the user's. */
  private someoneElse(u: number, a: Addressed, text: string): boolean {
    if (a.via !== 'conversation' && a.via !== 'answer') return false;
    const voice = this.voices.get(u);
    if (!voice || !this.deps.voiceOf) return false;
    // Saying the name addresses Wayward whoever says it.
    if (matchWake(text, this.deps.wakeWord())) return false;
    return this.deps.voiceOf(voice) === 'other';
  }

  /** Learn the user's voice from a command they gave. */
  private enrollFrom(a: Addressed): void {
    if (!this.deps.enroll) return;
    const voices: Float32Array[] = [];
    for (const u of a.parts.keys()) {
      const v = this.voices.get(u);
      if (v) voices.push(v);
    }
    if (voices.length) this.deps.enroll(voices, a.via === 'hotkey' || a.via === 'wake');
  }

  /**
   * How long to wait after an utterance closes before sending. A finished
   * sentence goes almost at once (speech that follows steers the task it
   * started); a short or trailing one waits for more.
   */
  private endpointFor(command: string): number {
    if (soundsUnfinished(command)) return TIMING.unfinishedMs;
    const via = this.addressed?.via;
    if (via === 'answer' || this.deps.taskRunning?.()) return TIMING.completeMs;
    const words = command.split(/\s+/).filter(Boolean).length;
    if (words >= 3 && /[.?!]["')\]]?$/.test(command.trim())) return TIMING.completeMs;
    return TIMING.endpointMs;
  }

  private armQuiet(ms: number): void {
    this.clear('quiet');
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      if (!this.addressed || this.openUtt !== null) return;
      if (this.commandText()) this.send();
      else {
        this.deps.log('info', 'voice: addressed but nothing followed; listening for the name again');
        this.endAddressed();
      }
    }, ms);
  }

  private clear(which: 'endpoint' | 'quiet' | 'max' | 'conv'): void {
    const key = `${which}Timer` as 'endpointTimer' | 'quietTimer' | 'maxTimer' | 'convTimer';
    const t = this[key];
    if (t) clearTimeout(t);
    this[key] = null;
  }

  private clearAll(): void {
    this.clear('endpoint');
    this.clear('quiet');
    this.clear('max');
  }
}
