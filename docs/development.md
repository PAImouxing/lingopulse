# 开发与构建说明

## 架构概览

- `extension/` — Chrome Manifest V3 扩展（固定公钥，对应扩展 ID `fllaonihkhclnjkiafgjihkkjppennbp`）。
- `host/DragonLabHost.cs` — C# Native Messaging 桥接程序，连接 Chrome 标准输入输出与本机回环守护进程。
- `host/lab_daemon.py` — 单例共享守护进程，负责管理翻译引擎、短语路由、OCR 与可选语音 worker。
- `host/tier_router.py` — 只读本地短语库路由。
- `host/pro_pack/` — 四个 MIT 许可的可选领域术语包及完整性校验逻辑（默认全部关闭）。
- `scripts/` — `install.ps1`、`uninstall.ps1`、`doctor.py`、`build-host.ps1`、`assets.json`。

## 编译原生宿主

在 Windows 上使用系统自带的 .NET Framework 编译器即可构建：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-host.ps1
```

生成的 `host/DragonLabHost.exe` 仅用于本地运行或发布打包，已被 `.gitignore` 排除。

## 隔离验证

使用 `-NoRegister` 可在不修改注册表的前提下验证安装与自检：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Lite -DryRun -NoRegister
.\.venv\Scripts\python.exe .\scripts\doctor.py --lite --no-register
```
