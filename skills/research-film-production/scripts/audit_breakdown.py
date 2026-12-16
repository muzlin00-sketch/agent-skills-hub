#!/usr/bin/env python3
"""分段视频描述的一致性检查。

用法:
    python audit_breakdown.py <分段根目录>

检查每段子文件夹是否满足：
  1. 恰好一份 *.md 描述
  2. 有"本段独立说明"或等价的全局约束节
  3. 每个镜头都有"对应旁白"字段
  4. 不残留"口播"字样（下游可能理解成画面文本）
  5. 不残留 `- **字幕**` 字段（会让生成端去烧字幕）
  6. 配图有两位数字编号
  7. 时间码形如 mm:ss.ff 且百分秒是 0.04 的倍数

只报告，不改文件。退出码 0 = 无硬错误，1 = 有硬错误。
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

TIME_RE = re.compile(r"(\d{2}):(\d{2})\.(\d{2})")
SHOT_RE = re.compile(r"^###+\s*镜头\s", re.M)
NARR_RE = re.compile(r"^- \*\*对应旁白\*\*", re.M)
SUBTITLE_FIELD_RE = re.compile(r"^- \*\*字幕\*\*", re.M)
IMG_RE = re.compile(r"^\d{2}[_-]")


def check_segment(folder: Path) -> tuple[list[str], list[str]]:
    errs: list[str] = []
    warns: list[str] = []

    mds = sorted(folder.glob("*.md"))
    if len(mds) != 1:
        errs.append(f"描述文件数量为 {len(mds)}，应为 1")
        return errs, warns
    text = mds[0].read_text(encoding="utf-8")

    if "本段独立说明" not in text and "全局约束" not in text:
        warns.append("缺少本段独立说明/全局约束节，单段投喂可能信息不全")

    shots = len(SHOT_RE.findall(text))
    narr = len(NARR_RE.findall(text))
    if shots and narr != shots:
        warns.append(f"镜头 {shots} 个，对应旁白 {narr} 条，数量不一致")

    if "口播" in text:
        errs.append("残留“口播”，建议改为“旁白”并声明画外音")

    if SUBTITLE_FIELD_RE.search(text):
        errs.append("残留“- **字幕**”字段，生成端可能真去烧字幕")

    imgs = [p for p in folder.iterdir()
            if p.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}]
    for p in imgs:
        if not IMG_RE.match(p.name):
            warns.append(f"配图缺两位编号: {p.name}")

    bad_times = []
    for h, m, s in TIME_RE.findall(text):
        frames = int(s) / 4.0  # 25fps 下百分秒应是 0.04 的倍数
        if abs(frames - round(frames)) > 1e-6:
            bad_times.append(f"{h}:{m}.{s}")
    if bad_times:
        warns.append(f"时间码未对齐整帧(25fps): {', '.join(sorted(set(bad_times))[:5])}")

    return errs, warns


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    root = Path(sys.argv[1])
    if not root.is_dir():
        print(f"目录不存在: {root}")
        return 2

    segs = sorted([d for d in root.iterdir() if d.is_dir()])
    if not segs:
        print(f"{root} 下没有子文件夹")
        return 2

    total_err = 0
    for seg in segs:
        errs, warns = check_segment(seg)
        status = "FAIL" if errs else ("WARN" if warns else "PASS")
        print(f"[{status}] {seg.name}  (图 {len([p for p in seg.iterdir() if p.suffix.lower() in {'.png','.jpg','.jpeg','.webp'}])} 张)")
        for e in errs:
            print(f"    x {e}")
        for w in warns:
            print(f"    ! {w}")
        total_err += len(errs)

    print(f"\n合计硬错误 {total_err} 项")
    return 0 if total_err == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
