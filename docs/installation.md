# 安装与排查指南

## 安装参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `-Lite` | 关闭 | 仅安装网页和图片翻译，跳过语音模型及语音依赖 |
| `-Mirror` | 关闭 | PyPI 使用清华镜像，Whisper 使用 `hf-mirror.com` |
| `-Backend` | `Auto` | 可选 `Auto`、`CUDA`、`Vulkan`、`CPU` |
| `-Repair` | 关闭 | 校验并补齐当前安装目录的缺失组件 |
| `-DryRun` | 关闭 | 仅输出安装计划，不写入文件、不下载 |
| `-NoRegister` | 关闭 | 不修改 Windows 注册表（开发与隔离测试使用） |

示例：

```powershell
.\scripts\install.ps1 -Mirror
.\scripts\install.ps1 -Lite -Mirror
.\scripts\install.ps1 -Backend Vulkan
.\scripts\install.ps1 -Backend CPU
.\scripts\install.ps1 -Repair
.\scripts\install.ps1 -DryRun
```

## 升级路径

- 从轻量版升级为完整版：在原安装目录直接运行 `.\scripts\install.ps1`，已通过 SHA-256 校验的模型与引擎会直接复用。
- 移动安装目录后：在新位置重新运行 `.\scripts\install.ps1` 以更新宿主配置和注册表路径。

## 常见排查

1. **自检**：在安装目录运行 `.\.venv\Scripts\python.exe .\scripts\doctor.py`。
2. **宿主检查**：运行 `.\host\DragonLabHost.exe --self-test`，确认 `ok: true` 且 `allowedOriginsCount` 为 `1`。
3. **注册表冲突**：如果本机已有其他目录注册了 `local.dragon.lab`，安装器会提示现有路径，确认后再切换。
4. **非 NVIDIA 显卡听译**：完整版在 AMD、Intel 或纯 CPU 设备上自动将 Whisper 切换到 CPU `int8`，SenseVoice 默认运行在 CPU。

## 卸载

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
```

可选参数：`-KeepModels` 保留已下载模型，`-DryRun` 仅预览将移除的项目。
