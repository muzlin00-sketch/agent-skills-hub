---
name: matting-quick-call
description: 使用本地 BiRefNet-matting 为图片或视频去背景，输出透明 RGBA PNG、帧序列或绿幕预览视频；适用于人物、道具和游戏素材抠像。
scope: universal
---

# 抠像快速调用

1. 确认输入、用途与输出形态：图片输出 PNG 文件；视频输出 RGBA PNG 序列目录，可追加绿幕/暗底 mp4。
2. 检查 Python 环境、依赖和已有模型；模型路径按配置键 `models.birefnet-matting` 取值（`BIREFNET_MODEL_DIR` 环境变量优先，实际值见本机配置 `~/.agents/config/local.json`）。跨机先核实实际位置与设备，避免把本机硬件当成通用前提。
3. 先跑一图或短片段检查发丝、半透明区域、白边、运动帧与色键冲突，再扩大处理。

```powershell
python "$env:USERPROFILE/.agents/skills/matting-quick-call/scripts/matte_media.py" -i input.png -o output.png
python "$env:USERPROFILE/.agents/skills/matting-quick-call/scripts/matte_media.py" -i input.mp4 -o frames --bg green --size 432x768 --fps 24 --batch 4
```

4. `--bg green|dark` 只为视频增加预览；`--size` 默认 432x768 且只控制预览视频，RGBA 图片/帧保留输入尺寸。`--fps` 默认 24，只设置预览编码帧率，不重采样输入帧；源帧率不同会改变预览时长，保留源速可用 `--fps 0`。`--batch` 默认 4，设备默认 cuda。当前推理函数仍写死 CUDA autocast，CPU 路线未经验证。
5. 当前视频帧按零起连续编号，完整批次与尾批共用已读帧计数；交付前仍核对帧数、排序与实际推理结果。图片和帧序列的 alpha 后处理不等于已做白底去污染，该操作只在背景合成分支执行。本轮编号离线验证不代表模型推理已通过。
6. 检查输出尺寸、alpha、边缘和帧序列；视频再确认时长/帧率。引擎接入按项目注册表、角色配置与 shader 约定处理，素材路径由项目定义。
7. 判定「抠像质量问题」前先排除两条：输入按「能否被 `cv2.imread` 解成图片」分流、不看扩展名，读不进来的文件（16bit、CMYK、部分动图或损坏文件）会落到视频分支并报 `cannot open input`；输入 PNG 即使自带 alpha，也会按 `IMREAD_COLOR` 丢掉原 alpha 再进模型。图片分支不处理 `--bg`，只写单个文件。

实现、依赖、后处理范围、通用引擎接入与修订记录见[抠像与后处理资料](../../knowledge/知识库/内容制作类/抠像与后处理领域地图.md)。脚本 `--help` 可离线查看参数；模型推理结果需另行验收。
