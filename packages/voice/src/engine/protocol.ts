// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Messages between the engine host (wayward-core) and the engine child.
 * Sent over the fork IPC channel with `serialization: 'advanced'`, so PCM
 * travels as typed arrays without a JSON detour.
 */

import type { Voiceprint } from '../api.ts';

export type HostMessage =
  | {
      op: 'init';
      threads: number;
      dictationDir: string;
      /** Default 'transducer' (Parakeet). */
      dictationKind?: 'transducer' | 'dolphin' | 'qwen3';
      /** Qwen3-ASR language hint ("Japanese"). */
      asrLanguage?: string;
      vadPath: string;
      hotwordsScore: number;
      maxActivePaths: number;
      /** Speaker embedding model (TitaNet small); finals then carry a voiceprint. */
      speakerModel?: string;
    }
  | { op: 'speaker.model'; path: string }
  | { op: 'warm'; id: number }
  | { op: 'listen.open'; sid: string; hotwords: string[]; partialEveryMs?: number; voiceprint?: Voiceprint }
  | { op: 'listen.audio'; sid: string; pcm: Int16Array }
  | { op: 'listen.mode'; sid: string; partials: 'all' | 'head' | 'tail' }
  | { op: 'listen.stop'; sid: string }
  | { op: 'listen.cancel'; sid: string }
  | { op: 'decode'; id: number; pcm: Int16Array; hotwords: string[] }
  | { op: 'unload' };

export type ChildMessage =
  | { ev: 'ready'; pid: number }
  | { ev: 'warmed'; id: number; error?: string; loadMs?: number }
  | { ev: 'listen.ready'; sid: string }
  | { ev: 'listen.speech'; sid: string; utterance: number; t0: number }
  | { ev: 'listen.partial'; sid: string; utterance: number; text: string; tail?: boolean }
  | { ev: 'listen.final'; sid: string; utterance: number; text: string; t0: number; t1: number; voice?: Float32Array; focused?: boolean }
  | { ev: 'listen.done'; sid: string; heardSpeech: boolean; finals: number }
  | { ev: 'listen.error'; sid: string; message: string; fatal?: boolean }
  | { ev: 'decoded'; id: number; text?: string; error?: string; ms?: number }
  | { ev: 'log'; level: 'debug' | 'info' | 'warn'; message: string }
  | { ev: 'fatal'; message: string };
