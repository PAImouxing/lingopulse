# Third-Party Licenses

LingoPulse original source code and the four optional domain glossary packs under `host/pro_pack/packs/` are licensed under the [MIT License](LICENSE).

Pretrained model weights and external runtime binaries are not committed to Git. Release packages and installer downloads remain subject to their respective upstream licenses:

| Component | Upstream | License | Role |
| --- | --- | --- | --- |
| **llama.cpp** (`b13705`) | [ggml-org/llama.cpp](https://github.com/ggml-org/llama.cpp) | MIT | Local translation inference server (CUDA / Vulkan / CPU) |
| **Tencent HY-MT1.5-1.8B derivative** | [Tencent-Hunyuan/HY-MT](https://github.com/Tencent-Hunyuan/HY-MT) | [Tencent HY Community License](LICENSE-HY-MT1.5.txt) | Quantized local translation weights (`translation-q4_k_m.gguf`) |
| **SenseVoiceSmall** | [FunAudioLLM/SenseVoice](https://github.com/FunAudioLLM/SenseVoice) | FunASR Model License v1.1 (verify weight terms before redistribution) | CPU INT8 speech recognition for CJK and English live audio |
| **sherpa-onnx** | [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | Apache-2.0 | Runtime bindings for SenseVoiceSmall |
| **Whisper Turbo CT2** | [mobiuslabsgmbh/faster-whisper-large-v3-turbo](https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo) | MIT (verify upstream OpenAI Whisper terms) | Multilingual speech recognition fallback in full installation |
| **CTranslate2** | [OpenNMT/CTranslate2](https://github.com/OpenNMT/CTranslate2) | MIT | Inference engine for Whisper Turbo |
| **faster-whisper** | [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper) | MIT | Whisper wrapper and Silero VAD asset |
| **Silero VAD** | [snakers4/silero-vad](https://github.com/snakers4/silero-vad) | MIT | Voice activity detection |
| **RapidOCR** | [RapidAI/RapidOCR](https://github.com/RapidAI/RapidOCR) | Apache-2.0 | Local OCR engine |
| **PP-OCR default & Korean models** | [RapidAI/RapidOCR](https://github.com/RapidAI/RapidOCR) / PaddleOCR | Apache-2.0 (verify individual model cards) | Default (`ppocrv6_small`) and Korean (`ppocrv5_korean`) image recognition |
| **ONNX Runtime** | [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime) | MIT | ONNX model execution (CPU or CUDA) |
| **quick-lru** | `extension/vendor/quick-lru.js` | MIT | In-memory translation cache (`quick-lru.LICENSE.txt`) |
| **Bluesky / emoji-translator** | `extension/vendor/` | MIT | Social UI terminology notices |

> **SenseVoiceSmall attribution:** *SenseVoiceSmall by FunAudioLLM / FunASR, Alibaba Group.*
>
> **Territory notice:** The Tencent HY Community License (`LICENSE-HY-MT1.5.txt`) does **not** apply in the European Union, the United Kingdom, or South Korea.
