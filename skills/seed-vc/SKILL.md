---
name: seed-vc
description: 调用已部署的 Seed-VC 对现有录音换音色、语音转换、歌声转换和 V2 声纹/口音转换。用户提供源音频及参考音色，或询问本地变声模型状态时使用；不是文字转语音，不负责 ASR。先识别机器，仅在已安装 Seed-VC 的设备执行，不自动访问远端或安装模型。
scope: work
---

# Seed-VC 音色转换

## 职责与边界

- 输入是已有的源音频和有权使用的参考音色，不是文字。文字配音与语音转写使用 `voice-direction` 技能。
- 执行前加载 `host-detect`，确认设备与 GPU。开发主机 Windows 已部署；其他设备先检查环境，不擅自远程调用。
- 不要求 WebUI 在线，调用脚本直接执行模型 CLI；不会重启用户 WebUI，也不结束其他 Python 进程。
- 权重与虚拟环境留在模型目录，不复制到技能仓库。

## 路径与调用

团队技能源目录由链接发现，下面示例使用用户入口。脚本零 Node 依赖。

【Windows / pwsh 7】（模型目录读配置键 `models.seed-vc`，也可用 `--model-dir` 或 `SEED_VC_HOME` 临时覆盖；未配置时会报出该键名与本机配置路径）

```powershell
node "$env:USERPROFILE/.agents/skills/seed-vc/scripts/seed-vc.mjs" status
node "$env:USERPROFILE/.agents/skills/seed-vc/scripts/seed-vc.mjs" convert `
  --source "<原音路径>.wav" --target "<参考音路径>.wav" --mode vc
```

【macOS / Linux：仅已自行部署模型时可用；共享技能目录为 `~/.agents/skills`】

```bash
node ~/.agents/skills/seed-vc/scripts/seed-vc.mjs status --model-dir /path/to/seed-vc
node ~/.agents/skills/seed-vc/scripts/seed-vc.mjs --help
```

- `--mode vc`：普通语音换音色，默认 25 步。
- `--mode svc`：保持旋律的歌声换音色，默认 30 步、启用 F0；源音频建议先去伴奏。本技能不包含人声分离。
- `--mode v2`：V2 声纹/风格转换，默认 25 步；较慢，不自动启用编译。加 `--no-style` 跳过 AR 风格转换。
- `--steps` 正整数；`--length` 正数；`--semitones` 仅 svc 可用。
- `--output-root` 是输出父目录；每次创建唯一子目录，禁止覆盖既有产物。
- 输入相对路径相对调用者当前目录解析，模型工作目录固定为部署根目录。

## 验收与排障

1. 先运行 `status`：检查模型目录、独立 Python、CUDA、ffmpeg/ffprobe 和推理脚本。状态检查不会加载大权重。
2. 若 WebUI 已占显存，不擅自关闭；显存不足时让用户关闭闲置任务或改用现有 WebUI。
3. `convert` 真实执行并验证输出 WAV 的时长、采样率、非空与有限采样值，最后输出 JSON 结果；不能只根据进度条宣布成功。
4. 结果包含 `outputDirectory` 和音频信息。交付时链接实际输出，必要时用 present 提供文件卡片。
5. 缺 ffprobe 会让 Gradio 流式播放在推理完成后失败。环境修复后需重启旧 WebUI；不能靠禁用警告解决。
6. CLI 成功不代表人耳听感已验收，也不代表实时麦克风路由或训练已验证。实时 GUI 需人工配置输入输出，防止 Voicemeeter 回环。

## 环境约定

- 模型位置：显式 `--model-dir` > `SEED_VC_HOME` > Windows 默认部署目录；其他平台必须显式配置。
- `SEED_VC_PYTHON` 可覆盖模型 Python；默认部署目录内 `.venv`。
- 本技能不修改全局 PATH、不联网下载、不升级依赖、不启动常驻服务。
- 新会话的技能目录发现可能需要重新加载；文件建链成功不等于当前会话的工具目录已热更新。
