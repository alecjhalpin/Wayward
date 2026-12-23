# Wayward source and license notices

Wayward v0.1.0 is an independent modification of [Kelpie](https://github.com/HenriGrimm/Kelpie) by Henri Grimm and the Kelpie contributors. The imported application is licensed under the [Apache License, Version 2.0](LICENSE). The same license applies to Wayward's changes to the application code. This license does not grant trademark rights or imply endorsement by upstream. Third-party code, models and artwork retain their own terms.

## Source record

| Item | Value |
| --- | --- |
| Upstream version | 0.1.6 on main |
| Upstream commit | [`b3d320a436d4194f859de61ad0b2a2d8c3895cf1`](https://github.com/HenriGrimm/Kelpie/commit/b3d320a436d4194f859de61ad0b2a2d8c3895cf1) |
| Wayward import commit, with no parents | `e50b5252999bd2662cd9917d155155e3b95c10cf` |
| Git tree at both commits | `617d4a6bed8273f0fd4fa7eadc67c507e56d56cd` |

The root commit preserves all 333 tracked files and their modes, including three executable scripts, three workflows, hidden files, 35 PNGs, an ICNS file and the bundled ONNX model. The upstream tree contains no submodules or Git LFS pointers. Its history is separate.

**Modification notice.** Wayward contributors changed the product identity, package and app identifiers, version metadata, user-visible text, voice activation names, private storage locations, packaging, update and release configuration, tests and documentation. The static Wayward site is new. The exact set of changes, including manifest, lockfile, binary and renamed files, can be inspected with `git diff --name-status e50b5252999bd2662cd9917d155155e3b95c10cf HEAD`. Keep this record, the applicable copyright and modification notices, the license and the third-party notices with redistributed copies.

### Earlier ports

Upstream credits [Minnow at 27dca8151](https://github.com/HenriGrimm/Minnow/tree/27dca81517f63eac9393a2097b8cec9ccd5b017d) for parts of the voice engine and other code. Minnow itself uses the AGPL. The [upstream licensing and reuse record, sections 4 and 6](https://github.com/HenriGrimm/Kelpie/blob/b3d320a436d4194f859de61ad0b2a2d8c3895cf1/docs/PLAN.md) documents relicensing of the ported code for Kelpie under Apache 2.0 and identifies the excluded outside contribution. This import uses the code as distributed in Kelpie. The Apache license here does not extend to the separate Minnow repository.

## Models and runtimes

The bundled [Silero VAD](https://github.com/snakers4/silero-vad) model is Copyright (c) 2020-present Silero Team, MIT. The original 643,854-byte file has SHA-256 `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6`. See the MIT text and speech credits in [packages/voice/resources/NOTICE.md](packages/voice/resources/NOTICE.md), installed as `voice/NOTICE.md` in app resources.

The following model weights are separate downloads, selected according to machine, language and settings. The speech archives are ONNX exports by [k2-fsa sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models), used without further modification. The [speaker model](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models) is also an ONNX export by k2-fsa sherpa-onnx.

| Model and creator | Terms |
| --- | --- |
| NVIDIA Parakeet TDT 0.6B [v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2), [v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) and [110M](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [Dolphin small](https://huggingface.co/DataoceanAI/dolphin-small) by DataoceanAI and Tsinghua University | Apache 2.0 |
| [Qwen3-ASR 0.6B](https://huggingface.co/Qwen/Qwen3-ASR-0.6B) by Alibaba Qwen | Apache 2.0 |
| [NVIDIA TitaNet small](https://catalog.ngc.nvidia.com/orgs/nvidia/teams/nemo/models/titanet_small) | [NeMo toolkit license](https://github.com/NVIDIA/NeMo/blob/main/LICENSE), Apache 2.0 |
| Alibaba Qwen models, GGUF conversions from Unsloth for [Qwen3.5-9B](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF) and [Qwen4-35B-A3B](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF) | Apache 2.0 |

The speech catalog in `packages/voice/src/models.ts` records archive checksums. The local language model catalog is under `profiles/` and `packages/core/src/models/profiles.ts`. Models chosen separately by a user have their own terms.

[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) includes the notices for the locked runtime dependencies, speech libraries and Windows driver crates. This software is based in part on the work of the Independent JPEG Group. Retain the license files supplied with Electron and Chromium and the MIT license in the bundled llama.cpp runtime. For builds with different runtimes, check their exact versions and terms before distribution.
