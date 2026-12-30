# 灵译 · LingoPulse

[English](README_EN.md)

灵译是一款在电脑本地运行的 Chrome 翻译扩展，支持网页、图片和视频语音翻译。

翻译和识别由本机完成，无需申请翻译 API 密钥。

## 功能

- **网页翻译** — 翻译网页正文、长帖、评论和社交时间线，支持对照原文。
- **图片翻译** — 框选网页中的图片或文字区域，识别并翻译其中的内容。
- **语音听译** — 为直播和视频生成实时双语字幕，点击后开始听译。
- **术语保护** — 在翻译时保留人名、专有名词和常用术语，支持按需启用领域词表。

## 界面预览

| 网页与图片 | 语音与字幕 |
| --- | --- |
| ![网页翻译设置](docs/popup-page-dark.png) | ![语音听译设置](docs/popup-voice-dark.png) |

![视频双语字幕](docs/caption-overlay.png)

![图片区域翻译](docs/image-ocr-glass.png)

## 快速开始

支持 Windows x64 和 Chrome 浏览器。

首次安装需要联网下载模型和运行组件。翻译模型的授权范围不包括欧盟、英国和韩国，安装前请阅读[模型许可证](LICENSE-HY-MT1.5.txt)。

### 1. 下载安装包

前往 [Releases](https://github.com/PAImouxing/lingopulse/releases/latest)，下载 `LingoPulse-Windows.zip`。

将压缩包解压到准备长期使用的目录，例如 `D:\LingoPulse`。

请保留这个目录，Chrome 需要从中加载扩展。

### 2. 选择安装方式

在解压后的文件夹中打开 PowerShell，任选一条命令运行。

**完整版**

包含网页翻译、图片翻译和直播、视频听译。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

**轻量版**

包含网页翻译和图片翻译，跳过语音模型和语音依赖。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Lite
```

下载较慢时，可以在命令末尾添加 `-Mirror`，使用国内镜像下载支持的依赖和模型。

安装程序会检测硬件、下载所需文件、配置本地服务并执行自检。

### 3. 加载 Chrome 扩展

1. 在 Chrome 地址栏打开 `chrome://extensions/`。
2. 开启右上角的“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择解压目录中的 `extension` 文件夹。

无需填写扩展 ID。

打开需要翻译的网页，点击浏览器工具栏中的灵译图标即可使用。

## 使用方法

### 网页

打开扩展面板，开启网页翻译。已经打开的网页可在首次安装后刷新一次。

### 图片

选择图片翻译功能，框选需要识别的区域，即可查看原文和译文。

### 直播与视频

播放视频后，点击页面浮窗或扩展工具栏中的听译按钮。

听译默认关闭，不会在打开网页时自动启动。使用结束后，可再次点击停止。

语音听译需要安装完整版。

## 硬件与磁盘空间

| 安装方式 | 包含功能 | 模型与推理引擎 |
| --- | --- | ---: |
| 轻量版 | 网页、图片 | 约 1.9 GB |
| 完整版 | 网页、图片、语音听译 | 约 3.7 GB |

以上为模型和推理引擎的估算大小。Python 环境、运行依赖以及安装期间的临时文件还需要额外空间。

NVIDIA 显卡使用 GPU 版 ONNX Runtime 和 CUDA 运行库时，Python 环境可能额外占用约 2 GB。

安装程序会根据设备选择翻译引擎。

| 硬件 | 翻译加速方式 |
| --- | --- |
| NVIDIA 显卡 | CUDA |
| 支持 Vulkan 的 AMD、Intel 显卡 | Vulkan |
| 无可用 GPU 加速 | CPU |

推荐使用 16 GB 内存。实时听译对处理器和显卡性能的要求高于普通网页翻译。

不同设备上的翻译速度和字幕延迟会有所差异。

## 更新与卸载

更新前请关闭正在运行的听译任务。

更新和故障排查方法见[安装说明](docs/installation.md)。

卸载本地运行组件时，在安装目录运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
```

随后在 `chrome://extensions/` 中移除灵译扩展。

## 隐私

网页翻译、图片文字识别和语音识别在本机运行。

- 翻译内容无需发送到第三方翻译服务。
- 安装时需要连接软件及模型下载源。
- 网页访问权限用于读取和显示翻译内容。
- 语音听译由用户手动开启。
- 翻译缓存保存在本机，默认不记录原始音频和原文日志。

## 开发

扩展使用 Chrome Manifest V3，本地宿主通过 Native Messaging 与扩展通信。

源码构建和调试方法见[开发说明](docs/development.md)。

## 许可证

灵译的原创源代码采用 [MIT License](LICENSE)。

翻译模型基于 Tencent HY-MT1.5-1.8B，由 [Tencent HY Community License](LICENSE-HY-MT1.5.txt) 约束。该许可不适用于欧盟、英国和韩国。

本项目由 PAImouxing 独立提供，与腾讯无关联，未获得腾讯赞助或背书。

语音识别模型包含 SenseVoiceSmall，遵循其模型许可协议。

*SenseVoiceSmall by FunAudioLLM / FunASR, Alibaba Group.*

其他组件及授权信息见[第三方许可证](THIRD-PARTY-LICENSES.md) 和 [NOTICE](NOTICE)。
