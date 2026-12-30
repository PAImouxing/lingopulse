# LingoPulse

[简体中文](README.md)

LingoPulse is a Chrome extension for translating web pages, images, and spoken audio on your Windows PC.

Translation and recognition run locally. No translation API key is required.

## Features

- Translate articles, long posts, comments, and social feeds.
- Select an image region to recognize and translate text.
- Display bilingual captions for live streams and videos.
- Preserve names and terminology with optional domain glossaries.

## Preview

| Web and image translation | Live captions |
| --- | --- |
| ![Web translation settings](docs/popup-page-dark.png) | ![Caption settings](docs/popup-voice-dark.png) |

![Bilingual captions](docs/caption-overlay.png)

![Image translation](docs/image-ocr-glass.png)

## Getting started

Requires Windows x64 and Google Chrome.

An internet connection is required during installation.

The translation model license excludes the European Union, the United Kingdom, and South Korea. Please review the [model license](LICENSE-HY-MT1.5.txt) before installing.

### 1. Download

Download `LingoPulse-Windows.zip` from the [latest release](https://github.com/PAImouxing/lingopulse/releases/latest).

Extract it to a permanent location, such as `D:\LingoPulse`.

### 2. Install

Open PowerShell in the extracted directory and choose one of the following options.

**Full installation**

Includes web translation, image translation, and live captions.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

**Lightweight installation**

Includes web and image translation without speech models or speech recognition dependencies.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Lite
```

The installer detects available hardware, downloads the required components, configures the native host, and runs a health check.

### 3. Load the extension

1. Open `chrome://extensions/`.
2. Enable Developer mode.
3. Select **Load unpacked**.
4. Choose the `extension` folder inside the installation directory.

No extension ID needs to be entered.

Open a web page and select LingoPulse from the Chrome toolbar.

## Live captions

Start playback, then select the listening control in the page overlay or extension toolbar.

Audio capture is off by default and starts only when requested.

Live captions require the full installation.

## System requirements

| Installation | Features | Models and inference engines |
| --- | --- | ---: |
| Lightweight | Web and images | About 1.9 GB |
| Full | Web, images, and audio | About 3.7 GB |

Python packages and temporary installation files require additional space.

On NVIDIA systems, GPU-enabled ONNX Runtime and CUDA dependencies may add approximately 2 GB to the Python environment.

The translation engine supports CUDA on NVIDIA devices, Vulkan on compatible AMD and Intel devices, and CPU inference.

16 GB of RAM is recommended. Translation speed and caption latency depend on the hardware.

## Uninstall

Run the following command from the installation directory.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
```

Remove the extension from `chrome://extensions/`.

See the [installation guide](docs/installation.md) for updates and troubleshooting.

## Privacy

Translation, text recognition, and speech recognition run on your computer.

Installation requires network access to download dependencies and models. Translation does not require a third-party translation service.

Translation caches are stored locally. Raw text and audio logging are disabled by default.

## Development

The Chrome extension communicates with a local native host through Native Messaging.

See the [development guide](docs/development.md) for build instructions.

## License

Original LingoPulse source code is available under the [MIT License](LICENSE).

The translation model is derived from Tencent HY-MT1.5-1.8B and is subject to the [Tencent HY Community License](LICENSE-HY-MT1.5.txt).

The license does not apply in the European Union, the United Kingdom, or South Korea.

LingoPulse is independently provided by PAImouxing. Tencent is not affiliated with, sponsoring, or endorsing this project.

SenseVoiceSmall is subject to its own model license.

*SenseVoiceSmall by FunAudioLLM / FunASR, Alibaba Group.*

See [third-party licenses](THIRD-PARTY-LICENSES.md) and [NOTICE](NOTICE) for additional terms and attribution.
