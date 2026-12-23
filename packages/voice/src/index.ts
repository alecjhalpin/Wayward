// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
export type { ListenEvent, ListenHandle, VoiceEngine, VoiceModelPaths, Voiceprint } from './api.ts';
export { createVoiceEngine, defaultChildEntry, engineThreadCount, VoiceEngineHost, DEFAULT_IDLE_MS } from './engine-host.ts';
export type { CreateVoiceEngineOptions, LogLevel, VoiceLog } from './engine-host.ts';
export {
  bundledVadPath,
  DICTATION_EN,
  DICTATION_EN_06B,
  DICTATION_EN_110M,
  DICTATION_EU,
  DICTATION_MODELS,
  DICTATION_ASIA,
  DICTATION_MULTI,
  dictationModelFor,
  installDictationModel,
  installSpeakerModel,
  resolveSpeakerModel,
  SPEAKER_MODEL,
  speakerModelPath,
  InstallError,
  waywardDictationDir,
  minnowDictationDir,
  resolveVoiceModels,
} from './models.ts';
export type {
  ArchiveSpec,
  DictationKind,
  DictationModel,
  InstallDictationModelOptions,
  InstallPhase,
  InstallProgress,
  ResolveVoiceModelsOptions,
  ResolveVoiceModelsResult,
  VoiceModelSource,
} from './models.ts';
export { correctHotwords } from './hotwords.ts';
export { parseWav, rmsInt16 } from './pcm.ts';
