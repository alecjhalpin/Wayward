// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Speculative first turn: Wayward starts thinking while the user is still
 * deciding whether they are done talking.
 *
 * At each natural pause the listener hands core the command so far; core
 * builds the exact first pilot call a task for it would make (fresh
 * observation, request last) and starts it here. If the user stays quiet,
 * the task starts with the same text, builds the same call, and gets the
 * reply that is already finished or nearly so. If the user goes on talking,
 * the speculation is aborted and the prompt prefix it evaluated stays in
 * llama-server's cache, so the next one only pays for the new words.
 *
 * Nothing here acts: a speculative reply is only text until the real task
 * parses it and every action goes through the classifier against the live
 * screen, as always. A reply is reused only for a byte-identical call, so a
 * changed screen or a different transcript simply misses.
 */

import type { ChatMessage, ChatResponse } from '../models/chat.ts';
import type { Pilot, PilotCall } from './session.ts';

export interface SpecCall {
  messages: ChatMessage[];
  grammar?: string;
  thinking?: boolean;
  maxTokens: number;
  /** Conversation id; not part of the key (the task reuses the reply under its own, the same one). */
  session?: string;
}

const keyOf = (c: SpecCall): string => JSON.stringify([c.messages, c.grammar ?? null, !!c.thinking, c.maxTokens]);

interface Running {
  key: string;
  abort: AbortController;
  promise: Promise<ChatResponse>;
  startedAt: number;
  done: boolean;
}

export class Speculator {
  private spec: Running | null = null;
  private warming = false;
  hits = 0;
  misses = 0;
  /** Called when a speculative call finishes (or fails), so the next draft can start. */
  onSettled: (() => void) | null = null;
  private log: (level: 'debug' | 'info', message: string) => void;

  constructor(log: (level: 'debug' | 'info', message: string) => void) {
    this.log = log;
  }

  /** A pilot that answers a call identical to the speculated one with its reply. */
  wrap(pilot: Pilot): Pilot {
    return {
      get vision() {
        return pilot.vision;
      },
      complete: async (call: PilotCall): Promise<ChatResponse> => {
        const spec = this.spec;
        if (spec && !spec.abort.signal.aborted) {
          if (spec.key === keyOf(call)) {
            this.spec = null;
            const onAbort = (): void => spec.abort.abort();
            call.signal.addEventListener('abort', onAbort, { once: true });
            const waitFrom = performance.now();
            try {
              const reply = await spec.promise;
              this.hits += 1;
              this.log('info', `speculation hit: first turn ${spec.done ? 'was ready' : `ready after ${Math.round(performance.now() - waitFrom)} ms more`}`);
              call.onText?.(reply.text, reply.text);
              return reply;
            } catch {
              if (call.signal.aborted) throw new Error('stopped');
              this.log('debug', 'speculation failed; asking again');
            } finally {
              call.signal.removeEventListener('abort', onAbort);
            }
          } else {
            // Free llama-server's single slot for the real call.
            this.misses += 1;
            this.log('debug', 'speculation miss: the request or screen changed');
            this.abort();
          }
        }
        return pilot.complete(call);
      },
    };
  }

  /** Start the speculative call (replacing any other). */
  start(pilot: Pilot, call: SpecCall): void {
    const key = keyOf(call);
    if (this.spec && this.spec.key === key && !this.spec.abort.signal.aborted) return;
    this.abort();
    const abort = new AbortController();
    const running: Running = { key, abort, startedAt: performance.now(), done: false, promise: Promise.resolve(null as unknown as ChatResponse) };
    running.promise = pilot.complete({ ...call, signal: abort.signal });
    running.promise.then(
      () => {
        running.done = true;
        this.onSettled?.();
      },
      () => this.onSettled?.(),
    );
    this.spec = running;
  }

  /**
   * Evaluate a prompt prefix (one token generated) so a later call only pays
   * for what follows it. Not aborted by speech: a half-evaluated prefix is
   * still cached.
   */
  warm(pilot: Pilot, messages: ChatMessage[], session?: string): void {
    if (this.warming) return;
    this.warming = true;
    const t = performance.now();
    pilot
      .complete({ messages, maxTokens: 1, signal: new AbortController().signal, session })
      .then((r) => this.log('debug', `warmed ${r.timings.promptEvaluated} prompt tokens in ${Math.round(performance.now() - t)} ms`))
      .catch(() => undefined)
      .finally(() => {
        this.warming = false;
      });
  }

  abort(): void {
    if (!this.spec) return;
    this.spec.abort.abort();
    this.spec = null;
  }

  /** A speculative call is running (not finished): the slot is taken. */
  get busy(): boolean {
    return !!this.spec && !this.spec.done && !this.spec.abort.signal.aborted;
  }

  get active(): boolean {
    return !!this.spec && !this.spec.abort.signal.aborted;
  }
}
