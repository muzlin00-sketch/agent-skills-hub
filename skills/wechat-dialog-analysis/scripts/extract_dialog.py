#!/usr/bin/env python3
"""Extract recent plain-text messages from a user's Windows WeChat database."""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import glob
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

# 固定导出目录：每次解析结果都落到这里（技能自带，可被 cleanup_exports.py 定时清理）
EXPORT_DIR = Path(__file__).resolve().parent.parent / "exports"

# 不作为"对话对象"处理的账号（自己发给自己 / 系统号），--all 时自动跳过
IGNORE_USERNAMES = {"filehelper"}
IGNORE_LABELS = {"文件传输助手", "微信团队", "微信支付", "订阅号消息", "服务通知"}

for _s in (sys.stdout, sys.stderr):
    if hasattr(_s, "reconfigure"):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

try:
    import zstandard as zstd
except ImportError:
    zstd = None


def norm(value: object) -> str:
    return re.sub(r"\s+", "", str(value or "")).casefold()


def _wechat_scan_roots() -> list[Path]:
    """微信数据扫描根：环境变量 WECHAT_SCAN_ROOTS > 本机配置 ~/.agents/config/local.json（键 paths.wechat-scan-roots）。

    只认配置，不在脚本里写某台机器的盘符：数据放在哪台机器的哪个盘是配置事实，
    写成内置默认会让别的机器去扫一个不存在的目录。没配就是没配，由调用方走「找不到」。"""
    env = os.environ.get("WECHAT_SCAN_ROOTS")
    if env:
        return [Path(p) for p in env.split(os.pathsep) if p]
    try:
        lib = Path(__file__).resolve().parents[3] / "tools" / "lib"
        if str(lib) not in sys.path:
            sys.path.insert(0, str(lib))
        from tool_paths import tool_path
        cfg = tool_path("paths.wechat-scan-roots")
    except Exception:  # 共享库暂不可用：当作未配置，别猜路径
        cfg = None
    return [Path(p) for p in cfg] if cfg else []


def auto_db_dir() -> Path | None:
    roots = [Path(os.environ.get("USERPROFILE", ""))] + _wechat_scan_roots()
    candidates: list[Path] = []
    for root in roots:
        if root.exists():
            candidates.extend(Path(p) for p in glob.glob(str(root / "xwechat_files" / "*" / "db_storage")))
    candidates = [p for p in candidates if (p / "message" / "message_0.db").exists()]
    return max(candidates, key=lambda p: (p / "message" / "message_0.db").stat().st_mtime) if candidates else None


def is_sqlite(path: Path) -> bool:
    try:
        return path.read_bytes()[:16] == b"SQLite format 3\x00"
    except OSError:
        return False


# 密钥缓存：放在技能根目录（用 __file__ 推导，技能目录被移动也不会失效）
KEYS_CACHE = Path(__file__).resolve().parent.parent / "_wx_keys.json"


def _strip_meta(keys: dict) -> dict:
    return {k: v for k, v in keys.items() if not k.startswith("_")}


def _load_key_tool():
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "wcdb_key_tool_windows", Path(__file__).with_name("wcdb_key_tool_windows.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _decrypt_all(source: Path, key_map: dict, dest: Path) -> int:
    """用给定密钥解密 source 下各库到 dest，返回成功个数。"""
    tool = _load_key_tool()
    done = 0
    buf = io.StringIO()                       # 压掉 _decrypt_database 的 HMAC 刷屏
    with contextlib.redirect_stdout(buf):
        for db_file in sorted(source.rglob("*.db")):
            if db_file.name.endswith("-wal") or db_file.name.endswith(".decrypted.db"):
                continue
            rel = str(db_file.relative_to(source)).replace("/", "\\")
            entry = key_map.get(rel)
            if not entry or "enc_key" not in entry:
                continue
            out = dest / db_file.relative_to(source)
            out.parent.mkdir(parents=True, exist_ok=True)
            try:
                if tool._decrypt_database(str(db_file), str(out), bytes.fromhex(entry["enc_key"])):
                    done += 1
            except Exception:
                continue
    return done


def prepare_readable_db(source: Path) -> tuple[Path, tempfile.TemporaryDirectory[str] | None]:
    """Return a readable db_storage and optional temporary directory.

    优先用 `_wx_keys.json` **缓存密钥**解密：不需要微信在运行，秒级完成。
    缓存缺失/解不出时才回退到「从微信进程内存提取密钥 → 解密」，并把结果写入缓存供下次调用。
    （原先只有后一条路径：微信没开或进程名对不上就报 `Weixin.exe 未运行`，下游校验全挂。）
    """
    if is_sqlite(source / "message" / "message_0.db"):
        return source, None
    tool = Path(__file__).with_name("wcdb_key_tool_windows.py")
    if not tool.exists():
        raise RuntimeError("消息库已加密，但未找到 wcdb_key_tool_windows.py")

    temp = tempfile.TemporaryDirectory(prefix="wechat-dialog-")
    work = Path(temp.name)
    decrypted = work / "decrypted"

    # ① 先试缓存密钥（不需要微信在运行）
    if KEYS_CACHE.exists():
        try:
            key_map = _strip_meta(json.loads(KEYS_CACHE.read_text(encoding="utf-8")))
            if key_map and _decrypt_all(source, key_map, decrypted) > 0:
                return decrypted, temp
        except Exception:
            pass          # 缓存坏了或已过期 → 走下面的提取路径

    # ② 回退：提取密钥后解密，并把密钥缓存下来
    keys = work / "all_keys.json"
    commands = [
        [sys.executable, str(tool), "extract", "--db-dir", str(source), "--output", str(keys)],
        [sys.executable, str(tool), "decrypt", "--db-dir", str(source), "--keys", str(keys), "--output", str(decrypted)],
    ]
    for command in commands:
        result = subprocess.run(command, cwd=work, text=True, capture_output=True,
                                encoding="utf-8", errors="replace")
        if result.returncode:
            raise RuntimeError((result.stdout + "\n" + result.stderr).strip()[-2000:])
    try:
        if keys.exists() and not KEYS_CACHE.exists():
            KEYS_CACHE.write_text(keys.read_text(encoding="utf-8"), encoding="utf-8")
    except OSError:
        pass
    return decrypted, temp


def connect(path: Path) -> sqlite3.Connection:
    if not path.exists():
        raise RuntimeError(f"缺少数据库：{path}")
    return sqlite3.connect(str(path))


def resolve_contact(db: Path, requested: str) -> tuple[str, str]:
    c = connect(db / "contact" / "contact.db")
    rows = c.execute(
        "SELECT username, remark, nick_name, alias FROM contact "
        "WHERE delete_flag=0 OR delete_flag IS NULL"
    ).fetchall()
    c.close()
    q = norm(requested)
    exact = [(u, r or n or a or u) for u, r, n, a in rows if any(norm(v) == q for v in (u, r, n, a) if v)]
    if not exact:
        exact = [(u, r or n or a or u) for u, r, n, a in rows if any(q and q in norm(v) for v in (u, r, n, a) if v)]
    if not exact:
        raise RuntimeError(
            f"联系人未找到：{requested}。当前库现有 {len(rows)} 个联系人，"
            f"可尝试其中之一：{', '.join((u or r or n or a) for u, r, n, a in rows[:8])}"
        )
    return exact[0]


def table_for_user(db: Path, username: str) -> str:
    sc = connect(db / "session" / "session.db")
    row = sc.execute(
        "SELECT last_timestamp FROM SessionTable WHERE username=? ORDER BY last_timestamp DESC LIMIT 1",
        (username,),
    ).fetchone()
    sc.close()
    if not row or not row[0]:
        raise RuntimeError(f"找不到会话时间：{username}")
    target = int(row[0])
    mc = connect(db / "message" / "message_0.db")
    tables = [r[0] for r in mc.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'"
    ).fetchall()]
    best: tuple[int, str] | None = None
    for table in tables:
        try:
            maximum = mc.execute(f"SELECT MAX(create_time) FROM [{table}]").fetchone()[0]
        except sqlite3.Error:
            continue
        if maximum is None:
            continue
        candidate = (abs(int(maximum) - target), table)
        if best is None or candidate[0] < best[0]:
            best = candidate
    mc.close()
    if best is None or best[0] > 5:
        raise RuntimeError(f"消息表无法与会话时间匹配：{username} / {target}")
    return best[1]


def resolve_all_tables(db: Path, since: int) -> list[tuple[str, str]]:
    """把 message_0.db 里最近有消息的 Msg_ 表映射为 (username, 显示名)。

    遍历所有 Msg_ 表的 MAX(create_time)，与 SessionTable.last_timestamp 精确
    匹配定位归属联系人，再从 contact.db 解析备注/昵称。返回按最近活跃排序。
    """
    sc = connect(db / "session" / "session.db")
    sess = {int(ts): uname for uname, ts in sc.execute(
        "SELECT username, last_timestamp FROM SessionTable WHERE last_timestamp IS NOT NULL")}
    sc.close()
    cc = connect(db / "contact" / "contact.db")
    names = {u: (r or n or a or u) for u, r, n, a in cc.execute(
        "SELECT username, remark, nick_name, alias FROM contact")}
    cc.close()
    mc = connect(db / "message" / "message_0.db")
    tables = [r[0] for r in mc.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")]
    out: list[tuple[str, str]] = []
    for table in tables:
        try:
            maximum = mc.execute(f"SELECT MAX(create_time) FROM [{table}]").fetchone()[0]
        except sqlite3.Error:
            continue
        if not maximum or int(maximum) < since:
            continue
        username = sess.get(int(maximum))
        if username and username not in IGNORE_USERNAMES:
            label = names.get(username, username)
            if label not in IGNORE_LABELS:
                out.append((username, label))
    mc.close()
    out.sort(key=lambda x: x[0])
    return out


def extract_all(db: Path, since: int, my_sender_id: int,
                min_messages: int = 5) -> list[dict]:
    """导出全部联系人 since 以来的消息（过滤掉消息数过少的边缘会话）。"""
    pairs = resolve_all_tables(db, since)
    records: list[dict] = []
    for username, label in pairs:
        table = table_for_user(db, username)
        c = connect(db / "message" / "message_0.db")
        rows = c.execute(
            f"SELECT local_id, real_sender_id, create_time, message_content, "
            f"WCDB_CT_message_content, local_type FROM [{table}] "
            f"WHERE create_time>=? ORDER BY create_time", (since,)).fetchall()
        c.close()
        if len(rows) < min_messages:
            continue
        for local_id, sender, timestamp, content, ctype, local_type in rows:
            text = decode_content(content, ctype)
            if text:
                records.append({
                    "contact": label, "username": username, "table": table,
                    "local_id": local_id, "sender": "我" if sender == my_sender_id else "对方",
                    "sender_id": sender, "time": dt.datetime.fromtimestamp(timestamp).isoformat(sep=" ", timespec="seconds"),
                    "timestamp": timestamp, "local_type": local_type,
                    "content_type": ctype, "content": text,
                    "raw_xml": decode_content_raw(content) if local_type in (34,) else None,
                })
    records.sort(key=lambda r: (r["timestamp"], r["contact"], r["local_id"]))
    return records


def decode_content(value: object, content_type: int | None) -> str | None:
    if isinstance(value, str):
        text = value.strip()
        if text.startswith("<?xml") or text.startswith("<msg") or "<msg>" in text:
            if "<img " in text or "<img>" in text:
                return "[图片消息]"
            if "<voicemsg" in text:
                return "[语音消息]"
            if "<videomsg" in text:
                return "[视频消息]"
            if "<emoji" in text:
                return "[表情消息]"
            return "[结构化消息]"
        return value
    if not isinstance(value, (bytes, bytearray)):
        return None
    raw = bytes(value)
    if zstd is not None:
        try:
            raw = zstd.ZstdDecompressor().decompress(raw)
        except Exception:
            pass
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return f"[非文本消息 type={content_type}]"
    return decode_content(text, content_type)


def decode_content_raw(value: object) -> str | None:
    """返回消息解压后的原始文本（用于语音/图片解析 aeskey 等），解不了则 None。"""
    if isinstance(value, str):
        return value
    if not isinstance(value, (bytes, bytearray)):
        return None
    raw = bytes(value)
    if zstd is not None:
        try:
            raw = zstd.ZstdDecompressor().decompress(raw)
        except Exception:
            pass
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def parse_since(value: str | None) -> int:
    if not value:
        return 0
    try:
        return int(value)
    except ValueError:
        return int(dt.datetime.fromisoformat(value).timestamp())


def latest_export(out_dir: Path, contact: str) -> Path | None:
    """返回 exports/ 里指定联系人时间戳最新的 jsonl 导出（用于回填语音文本）。"""
    safe = re.sub(r'[\\/:*?"<>|\s]', '_', contact)
    out = Path(out_dir) if out_dir else EXPORT_DIR
    if not out.is_dir():
        return None
    matches = sorted(out.glob(f"{safe}_对话_*.jsonl"),
                     key=lambda p: p.stat().st_mtime)
    return matches[-1] if matches else None


def extract_one(db: Path, requested: str, since: int, my_sender_id: int) -> list[dict]:
    username, label = resolve_contact(db, requested)
    table = table_for_user(db, username)
    c = connect(db / "message" / "message_0.db")
    rows = c.execute(
        f"SELECT local_id, real_sender_id, create_time, message_content, "
        f"WCDB_CT_message_content, local_type FROM [{table}] WHERE create_time>=? ORDER BY create_time",
        (since,),
    ).fetchall()
    c.close()
    out = []
    for local_id, sender, timestamp, content, ctype, local_type in rows:
        text = decode_content(content, ctype)
        if text:
            out.append({
                "contact": label,
                "username": username,
                "table": table,
                "local_id": local_id,
                "sender": "我" if sender == my_sender_id else "对方",
                "sender_id": sender,
                "time": dt.datetime.fromtimestamp(timestamp).isoformat(sep=" ", timespec="seconds"),
                "timestamp": timestamp,
                "local_type": local_type,
                "content_type": ctype,
                "content": text,
                "raw_xml": decode_content_raw(content) if local_type in (34,) else None,
            })
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="从微信本地库解析对话并导出到固定目录")
    ap.add_argument("--contact", "--name", action="append", dest="contacts")
    ap.add_argument("--all", action="store_true",
                    help="导出全部联系人的消息（配合 --since 使用）")
    ap.add_argument("--min-messages", type=int, default=5,
                    help="--all 模式下过滤掉消息数少于该值的边缘会话")
    ap.add_argument("--db-dir", type=Path)
    ap.add_argument("--since", help="Unix 秒或 YYYY-MM-DD HH:MM:SS")
    ap.add_argument("--my-sender-id", type=int, default=3)
    ap.add_argument("--out", type=Path, default=EXPORT_DIR,
                    help=f"固定导出目录（默认 {EXPORT_DIR}），可被 cleanup_exports.py 定时清理")
    args = ap.parse_args()
    source = args.db_dir or auto_db_dir()
    if source is None:
        raise RuntimeError("未找到 xwechat_files/*/db_storage，请手动指定 --db-dir")
    print(f"[使用 db_storage] {source}", file=sys.stderr)
    readable, temp = prepare_readable_db(source)
    stamp = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    try:
        records: list[dict] = []
        if args.all:
            records.extend(extract_all(readable, parse_since(args.since),
                                       args.my_sender_id, args.min_messages))
        else:
            if not args.contacts:
                ap.error("需要 --contact <名称>（可多次）或 --all")
            for contact in args.contacts:
                records.extend(extract_one(readable, contact, parse_since(args.since), args.my_sender_id))
        records.sort(key=lambda r: (r["timestamp"], r["contact"], r["local_id"]))
        out_dir = Path(args.out)
        out_dir.mkdir(parents=True, exist_ok=True)

        # 按联系人各自落一份 txt + jsonl，并入整体总览
        by_contact: dict[str, list[dict]] = {}
        for r in records:
            by_contact.setdefault(r["contact"], []).append(r)
        for label, group in by_contact.items():
            safe = re.sub(r'[\\/:*?"<>|\s]', '_', label)
            txt_path = out_dir / f"{safe}_对话_{stamp}.txt"
            with txt_path.open("w", encoding="utf-8") as f:
                f.write(f"与 {label} 的对话记录（{len(group)} 条，导出于 {stamp}）\n" + "=" * 50 + "\n")
                for r in group:
                    f.write(f"[{r['time']}] {label} {r['sender']}: {r['content']}\n")
            jl_path = out_dir / f"{safe}_对话_{stamp}.jsonl"
            with jl_path.open("w", encoding="utf-8") as f:
                for r in group:
                    f.write(json.dumps(r, ensure_ascii=False) + "\n")
            print(f"[已导出] {label}: {len(group)} 条 → {txt_path}")

        if records:
            print(f"[使用 db_storage] {source}", file=sys.stderr)
            for r in records:
                print(f"[{r['time']}] {r['contact']} {r['sender']}: {r['content']}")
        else:
            print("（无新增消息）", file=sys.stderr)
    finally:
        if temp is not None:
            temp.cleanup()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        raise SystemExit(2)
