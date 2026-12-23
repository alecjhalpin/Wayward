// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Each language with the real speech models: a spoken command with the name,
 * "stop", and "yes", as Wayward hears them.
 *
 *   node eval/voice/languages.ts [--data <dir>] [--tts <dir> [--piper <path>]] [--only de,zh,ja]
 *
 * Speech is synthesized per language: macOS `say` with an installed voice
 * for it (`voiceForLanguage`; System Settings › Accessibility › Spoken Content
 * adds more), or, with --tts, Piper voices unpacked in that folder
 * (`vits-piper-<lang>_<REGION>-<name>-medium`, from the sherpa-onnx tts-models
 * release) spoken by the `piper` command (`pip install piper-tts`; --piper
 * <path>), for Linux and CI. A language with no voice is skipped.
 *
 * Each clip goes through the language's dictation model (from --data, as the
 * app installs them) and then core's rules:
 *   wake  the transcript starts with the name and the command follows (matchWake)
 *   stop  the stop phrase is a stop (controlWord)
 *   yes   the yes phrase answers a confirm Wayward asked out loud (plainYes)
 * Synthetic voices are cleaner than people, so a pass here is necessary, not sufficient.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LANGUAGES, languageInfo } from '../../packages/protocol/src/languages.ts';
import { createVoiceEngine } from '../../packages/voice/src/engine-host.ts';
import { dictationModelFor, resolveVoiceModels } from '../../packages/voice/src/models.ts';
import { parseWav } from '../../packages/voice/src/pcm.ts';
import { voiceForLanguage } from '../../packages/voice/src/speak.ts';
import { plainYes } from '../../packages/core/src/wayward.ts';
import { setSpokenLanguage } from '../../packages/core/src/voice/lang.ts';
import { controlWord, matchWake } from '../../packages/core/src/voice/wake.ts';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const DATA = arg('data', process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Application Support/Wayward') : path.join(os.homedir(), '.wayward'));
const TTS_DIR = arg('tts', '');
const PIPER = arg('piper', 'piper');
/** Compare models: run every language through one family ("eu", "asia" or "multi") instead of its own. */
const FORCE = arg('force', '') as '' | 'eu' | 'asia' | 'multi';
const ONLY = arg('only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const RATE = 16000;

/** What a user says: the command (with the name, as the language may write it), a stop and a yes. */
const PHRASES: Record<string, { wake: string; stop: string; yes: string }> = {
  zh: { wake: '威沃德，打开Safari。', stop: '停下来！', yes: '好的。' },
  hi: { wake: 'वेवर्ड, सफ़ारी खोलो।', stop: 'रुको!', yes: 'हाँ, करो।' },
  es: { wake: 'Wayward, abre Safari.', stop: '¡Para!', yes: 'Sí, hazlo.' },
  fr: { wake: 'Wayward, ouvre Safari.', stop: 'Arrête !', yes: 'Oui, vas-y.' },
  ar: { wake: 'وايوارد، افتح سفاري.', stop: 'توقف!', yes: 'نعم، نفذ.' },
  pt: { wake: 'Wayward, abra o Safari.', stop: 'Pare!', yes: 'Sim, pode fazer.' },
  ru: { wake: 'Вейворд, открой Сафари.', stop: 'Стоп!', yes: 'Да, давай.' },
  id: { wake: 'Wayward, buka Safari.', stop: 'Berhenti!', yes: 'Ya, lakukan.' },
  de: { wake: 'Wayward, öffne Safari.', stop: 'Stopp!', yes: 'Ja, mach das.' },
  ja: { wake: 'ウェイワード、サファリを開いて。', stop: '止めて！', yes: 'はい、お願いします。' },
  tr: { wake: "Wayward, Safari'yi aç.", stop: 'Dur!', yes: 'Evet, yap.' },
  vi: { wake: 'Wayward, mở Safari.', stop: 'Dừng lại!', yes: 'Vâng, làm đi.' },
  ko: { wake: '웨이워드, 사파리 열어줘.', stop: '멈춰!', yes: '네, 해줘.' },
  fa: { wake: 'ویورد، سافاری را باز کن.', stop: 'بس کن!', yes: 'بله، انجام بده.' },
  th: { wake: 'เวย์เวิร์ด เปิดซาฟารี', stop: 'หยุด!', yes: 'ใช่ ทำเลย' },
  it: { wake: 'Wayward, apri Safari.', stop: 'Fermati!', yes: 'Sì, fallo.' },
  pl: { wake: 'Wayward, otwórz Safari.', stop: 'Stop!', yes: 'Tak, zrób to.' },
  uk: { wake: 'Келпі, відкрий Сафарі.', stop: 'Стоп!', yes: 'Так, давай.' },
  nl: { wake: 'Wayward, open Safari.', stop: 'Stop!', yes: 'Ja, doe maar.' },
  sv: { wake: 'Wayward, öppna Safari.', stop: 'Stopp!', yes: 'Ja, gör det.' },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wayward-languages-'));
let n = 0;
let macVoices: string | null = null;

/** 16 kHz mono PCM of `text` in language `code`, or null when no voice speaks it. */
function tts(code: string, text: string): Int16Array | null {
  if (TTS_DIR) return piper(code, text);
  if (process.platform !== 'darwin') return null;
  macVoices ??= execFileSync('/usr/bin/say', ['-v', '?'], { encoding: 'utf8' });
  const voice = voiceForLanguage(macVoices, code);
  if (!voice) return null;
  const file = path.join(tmp, `${n++}.wav`);
  execFileSync('/usr/bin/say', ['-v', voice, '-o', file, '--data-format=LEI16@16000', '--', text]);
  return parseWav(fs.readFileSync(file)).samples;
}

/** Piper (the `piper` command, `pip install piper-tts`) with a voice from TTS_DIR. */
function piper(code: string, text: string): Int16Array | null {
  const dir = fs.readdirSync(TTS_DIR).find((d) => d.startsWith(`vits-piper-${code}_`));
  if (!dir) return null;
  const root = path.join(TTS_DIR, dir);
  const model = fs.readdirSync(root).find((f) => f.endsWith('.onnx'))!;
  const file = path.join(tmp, `${n++}.wav`);
  execFileSync(PIPER, ['--model', path.join(root, model), '--output_file', file], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
  const wav = parseWav(fs.readFileSync(file));
  const floats = Float32Array.from(wav.samples, (v) => v / 32768);
  const resampled = resample(floats, wav.sampleRate);
  // Half a second of silence around it, as a mic would have.
  const pad = RATE / 2;
  const out = new Int16Array(resampled.length + pad * 2);
  resampled.forEach((v, i) => (out[pad + i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)))));
  return out;
}

function resample(x: Float32Array, from: number): Float32Array {
  if (from === RATE) return x;
  const out = new Float32Array(Math.floor((x.length * RATE) / from));
  for (let i = 0; i < out.length; i += 1) {
    const t = (i * from) / RATE;
    const j = Math.floor(t);
    out[i] = (x[j] ?? 0) * (1 - (t - j)) + (x[j + 1] ?? 0) * (t - j);
  }
  return out;
}

const engines = new Map<string, ReturnType<typeof createVoiceEngine>>();

function engineFor(code: string): ReturnType<typeof createVoiceEngine> | null {
  const base = languageInfo(code)!;
  const forced = FORCE ? { ...base, speech: FORCE, asr: base.asr ?? base.name } : base;
  const info = { ...forced, asr: forced.speech === 'multi' ? forced.asr : undefined };
  const model = dictationModelFor(info.speech);
  const resolved = resolveVoiceModels({ dataDir: DATA, model, minnowDir: null });
  if (resolved.status !== 'ready' || resolved.model !== model.id) return null;
  const key = `${resolved.models.dictationDir}|${info.asr ?? ''}`;
  let engine = engines.get(key);
  if (!engine) {
    engine = createVoiceEngine({ models: { ...resolved.models, ...(info.asr ? { asrLanguage: info.asr } : {}) } });
    engines.set(key, engine);
  }
  return engine;
}

let passed = 0;
let total = 0;
for (const lang of LANGUAGES) {
  const phrases = PHRASES[lang.code];
  if (!phrases || (ONLY.length && !ONLY.includes(lang.code))) continue;
  const engine = engineFor(lang.code);
  if (!engine) {
    console.log(`${lang.code}  |  model ${dictationModelFor(FORCE || lang.speech).id} not installed in ${DATA}`);
    continue;
  }
  await engine.warm();
  setSpokenLanguage(lang.code);
  const cells = [lang.code];
  for (const kind of ['wake', 'stop', 'yes'] as const) {
    let pcm: Int16Array | null = null;
    try {
      pcm = tts(lang.code, phrases[kind]);
    } catch {
      // the voice failed to load or speak
    }
    if (!pcm) {
      cells.push('no voice');
      continue;
    }
    const started = performance.now();
    const text = await engine.decode(pcm, ['Wayward']);
    const ms = Math.round(performance.now() - started);
    const ok = kind === 'wake' ? !!matchWake(text, 'Wayward')?.rest : kind === 'stop' ? controlWord(text, 'Wayward') === 'stop' : plainYes(text);
    total += 1;
    if (ok) passed += 1;
    cells.push(`${ok ? 'ok ' : 'MISS'} ${JSON.stringify(text)} ${ms} ms`);
  }
  console.log(cells.join('  |  '));
  // One engine at a time: Qwen3-ASR holds ~1.5 GB.
  for (const e of engines.values()) await e.dispose();
  engines.clear();
}

console.log(`\n${passed}/${total} passed`);
for (const engine of engines.values()) await engine.dispose();
fs.rmSync(tmp, { recursive: true, force: true });
