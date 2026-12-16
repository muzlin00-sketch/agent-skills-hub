#!/usr/bin/env python3
"""清理固定 exports/ 或其子目录内的旧 txt/jsonl 导出文件。

默认保留 30 天，--dry-run 仅预览；不递归、不清理目录或链接。
--dir 不能指向技能根、scripts、外部临时目录或含链接/junction 的路径。
"""
from __future__ import annotations

import argparse
import datetime as dt
import os
import stat
import sys
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parent.parent
EXPORT_DIR = SKILL_ROOT / "exports"


def reject_links(path: Path) -> None:
    """拒绝任一级符号链接或 Windows reparse point（包括 junction）。"""
    for part in (path, *path.parents):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise RuntimeError(f"路径包含链接或 reparse point，拒绝操作：{part}")


def resolve_safe_target(export_dir: Path) -> Path:
    requested = Path(os.path.abspath(export_dir))
    base = Path(os.path.abspath(EXPORT_DIR))
    reject_links(base)
    reject_links(requested)
    exp, root = requested.resolve(), base.resolve()
    if root == SKILL_ROOT.resolve() or (exp != root and root not in exp.parents):
        raise RuntimeError(f"只允许 exports 目录或其子目录，拒绝操作：{exp}")
    return exp


def main() -> int:
    ap = argparse.ArgumentParser(description="清理 wechat 对话解析导出目录")
    ap.add_argument("--dir", type=Path, default=EXPORT_DIR,
                    help="固定 exports/ 或其子目录（不递归）")
    ap.add_argument("--days", type=int, default=30, help="保留天数，默认 30，必须非负")
    ap.add_argument("--dry-run", action="store_true", help="只预览不删除")
    args = ap.parse_args()
    if args.days < 0:
        ap.error("--days 必须非负")
    export_dir = resolve_safe_target(args.dir)
    if not export_dir.exists():
        print(f"[INFO] 导出目录不存在，无需清理：{export_dir}")
        return 0
    if not export_dir.is_dir():
        raise RuntimeError(f"导出目标不是目录：{export_dir}")

    cutoff = dt.datetime.now().timestamp() - args.days * 86400
    count = total = 0
    for path in export_dir.iterdir():
        # lstat avoids following links even for file metadata.
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode)
                or getattr(info, "st_file_attributes", 0) & 0x400
                or path.suffix.lower() not in {".txt", ".jsonl"}
                or info.st_mtime >= cutoff):
            continue
        resolve_safe_target(path.parent)
        reject_links(path)
        count += 1
        total += info.st_size
        if not args.dry_run:
            path.unlink()
        print(f"[{'将删除' if args.dry_run else '删除'}] {path.name}（{info.st_size}B）")
    print(f"[{'预览' if args.dry_run else '完成'}] {count} 个文件，{total}B（保留 {args.days} 天）。")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        raise SystemExit(2)
