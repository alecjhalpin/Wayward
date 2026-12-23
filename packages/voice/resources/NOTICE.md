<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# Third-party models used by @wayward/voice

## Silero VAD (`silero_vad.onnx`, bundled)

- Role: finds where speech starts and stops (voice activity detection).
- License: **MIT**. Copyright (c) 2020-present Silero Team.
- Source: https://github.com/snakers4/silero-vad (this ONNX file is the copy
  sherpa-onnx redistributes with its `asr-models` release assets).
- SHA-256: `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6` (643,854 bytes).
- Copied unchanged from Minnow (`resources/voice/silero_vad.onnx`).

MIT License text:

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## NVIDIA Parakeet TDT 0.6B v2 (downloaded, not bundled)

- Role: English speech recognition, the default (`dictation-en-0.6b`).
- Attribution: **NVIDIA Parakeet TDT 0.6B v2 (CC-BY-4.0), ONNX export by k2-fsa sherpa-onnx**
- License: CC-BY-4.0, https://creativecommons.org/licenses/by/4.0/
  (model card: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2)
- Source: https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models
  (`sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2`, used unchanged).
- This attribution must also appear in Wayward's About window.

## NVIDIA Parakeet TDT 110M (downloaded, not bundled)

- Role: English speech recognition, the fallback (`dictation-en`).
- Attribution: **NVIDIA Parakeet TDT 110M (CC-BY-4.0), ONNX export by k2-fsa sherpa-onnx**
- License: CC-BY-4.0, https://creativecommons.org/licenses/by/4.0/
- Source: https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models
  (`sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2`, used unchanged).
- This attribution must also appear in Wayward's About window.

## NVIDIA TitaNet small (downloaded, not bundled)

- Role: voice match, a voiceprint per utterance so Wayward can tell the user's
  voice from other people's (`speaker-en`).
- Attribution: **NVIDIA TitaNet small (Apache-2.0), ONNX export by k2-fsa sherpa-onnx**
- License: Apache-2.0, the NVIDIA NeMo toolkit's license, which the model card
  applies to it (https://catalog.ngc.nvidia.com/orgs/nvidia/teams/nemo/models/titanet_small).
- Source: https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models
  (`nemo_en_titanet_small.onnx`, used unchanged).
- SHA-256: `ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e` (40,257,283 bytes).

## sherpa-onnx runtime (npm dependency, not in this folder)

`sherpa-onnx-node` and `sherpa-onnx-darwin-arm64` (which bundles onnxruntime) are
Apache-2.0 (k2-fsa) and MIT (onnxruntime, Microsoft).

## Not included

Kokoro TTS and Minnow's `phonemes.js` are deliberately not part of this package:
Kokoro's phonemizer is eSpeak NG (GPL-3.0). Speech output uses the macOS system
voice (`/usr/bin/say`). See docs/PLAN.md §4.
