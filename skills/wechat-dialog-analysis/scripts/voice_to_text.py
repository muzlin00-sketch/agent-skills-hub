#!/usr/bin/env python3
"""把微信语音消息一键转成文字（SenseVoice），并回填到导出 JSONL/TXT。

流程：定位并解密 db_storage → 按联系人/时间找出语音消息 → 从 media 库取音频
(SILK) → 用自带 silk_v3_decoder 解成 PCM/ffmpeg 封装 wav → 本地 SenseVoice ASR
→ 输出文本（含情绪），可选写回 exports/ 的 jsonl（新增 asr 字段）。

这是 wechat-dialog-analysis 技能的一部分；silk 解码器缓存在 ../tools/，
ffmpeg 复用 agent 共享工具目录（~/.agents/tools/bin，可用 FFMPEG 环境变量覆盖）。
"""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

THIS = Path(__file__).resolve()
SKILL = THIS.parent.parent
SCRIPTS = THIS.parent
TOOLS = SKILL / "tools"
EXPORTS = SKILL / "exports"
# 跨技能复用的共享工具目录（~/.agents/tools/bin），ffmpeg 等二进制只保留一份
SHARED_BIN = SKILL.parent.parent / "tools" / "bin"

# 依赖的本地组件路径（可被环境变量覆盖）
ASR_SCRIPT = os.environ.get(
    "ASR_SCRIPT",
    str(SKILL.parent.parent / "tools" / "voice" / "scripts" / "asr_transcribe.py"),
)
SILK_DECODER_URL = "https://github.com/kn007/silk-v3-decoder/releases/download/win/silk2mp3-full.zip"

for _s in (sys.stdout, sys.stderr):
    if hasattr(_s, "reconfigure"):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

# 复用 extract_dialog.py 的定位/解密能力
sys.path.insert(0, str(SCRIPTS))
import extract_dialog as ed  # noqa: E402


# ============================================================
# silk 解码器
# ============================================================

def ensure_silk_decoder() -> Path:
    """返回 silk_v3_decoder.exe 路径，缺失则从缓存/网络补齐到 tools/。"""
    path = TOOLS / "silk_v3_decoder.exe"
    if path.exists():
        return path
    TOOLS.mkdir(parents=True, exist_ok=True)
    print("[*] 首次使用：下载 silk 解码器到 tools/ ...")
    tmp = TOOLS / "_silk_dl.zip"
    req = urllib.request.Request(SILK_DECODER_URL, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=180) as r:
        data = r.read()
    tmp.write_bytes(data)
    with zipfile.ZipFile(tmp) as z:
        z.extractall(TOOLS)
    tmp.unlink(missing_ok=True)
    if not path.exists():
        raise RuntimeError("silk 解码器下载/解压失败")
    path.chmod(0o755)
    ff_bundled = TOOLS / "ffmpeg.exe"
    if ff_bundled.exists():
        ff_bundled.chmod(0o755)
    print(f"[decoder] 就绪：{path}")
    return path


def configured_ffmpeg():
    """ffmpeg 路径是机器事实：配置键 tools.ffmpeg.bin（环境变量 FFMPEG_BIN，旧简短名 FFMPEG 已登记为别名）。"""
    try:
        sys.path.insert(0, str(SKILL.parent.parent / "tools" / "lib"))
        from tool_paths import tool_path
        return tool_path("tools.ffmpeg.bin", None)
    except Exception:
        return os.environ.get("FFMPEG_BIN") or os.environ.get("FFMPEG")


def resolve_ffmpeg() -> Path:
    """按 配置键 tools.ffmpeg.bin → agent 共享工具目录 → 技能内 tools/ → PATH 顺序定位 ffmpeg。"""
    for cand in (configured_ffmpeg(), SHARED_BIN / "ffmpeg.exe",
                 SHARED_BIN / "ffmpeg", TOOLS / "ffmpeg.exe"):
        if cand and Path(cand).exists():
            return Path(cand)
    which = shutil.which("ffmpeg")
    if which:
        return Path(which)
    raise RuntimeError(
        "未找到 ffmpeg：设置配置键 tools.ffmpeg.bin（环境变量 FFMPEG_BIN），或放入 "
        f"{SHARED_BIN}（agent 共享工具目录），或加入 PATH。"
    )


def silk_to_wav(silk: Path, wav: Path, decoder: Path, ffmpeg: Path) -> None:
    """silk_v3_decoder 输出 24k 单声道 PCM，用 ffmpeg 封装成 wav。"""
    pcm = wav.with_suffix(".pcm")
    subprocess.run([str(decoder), str(silk), str(pcm)],
                   check=True, capture_output=True)
    subprocess.run([str(ffmpeg), "-y", "-f", "s16le", "-ar", "24000", "-ac", "1",
                    "-i", str(pcm), str(wav)],
                   check=True, capture_output=True)
    pcm.unlink(missing_ok=True)


# ============================================================
# 提取语音音频
# ============================================================

def extract_voice_audio(db, voices: list[dict], work: Path) -> list[tuple[dict, Path]]:
    """从解密后的库取出每段语音的音频(.silk)，返回 (meta, silk_path) 列表。

    decyped db 里 message/media 均可用；语音音频在 media_0.db 的 VoiceInfo
    .voice_data（按 chat_name_id+local_id 关联）。
    """
    media = db / "message" / "media_0.db"
    if not media.exists():
        # 某些库里媒体在单独文件
        cands = list((db / "message").glob("media*.db"))
        media = cands[0] if cands else media
    mc = sqlite3.connect(str(media))
    # Name2Id:rowid -> chat_name_id；找出两人对应 id
    n2id = {name: rid for rid, name in
            mc.execute("SELECT rowid,user_name FROM Name2Id")}
    results = []
    for v in voices:
        uname = v["username"]
        chat_id = n2id.get(uname)
        # 用 create_time 就近匹配 VoiceInfo（同一条语音 local_id 可能对不上）
        if chat_id is None:
            continue
        row = mc.execute(
            "SELECT voice_data FROM VoiceInfo WHERE chat_name_id=? ORDER BY ABS(create_time - ?) LIMIT 1",
            (chat_id, v["timestamp"]),
        ).fetchone()
        if not row or not row[0]:
            continue
        raw = bytes(row[0]).lstrip(b"\x02")
        silk = work / f"{v['username']}_{v['local_id']}.silk"
        silk.write_bytes(raw)
        results.append((v, silk))
    mc.close()
    return results


# ============================================================
# ASR
# ============================================================

def run_asr(wavs: list[Path], work: Path) -> dict[str, dict]:
    """一次加载模型识别多段 wav，返回 {basename_without_ext: textinfo}。"""
    if not wavs:
        return {}
    json_out = work / "_asr.json"
    cmd = [sys.executable, ASR_SCRIPT, *[str(p) for p in wavs],
           "--json", str(json_out)]
    subprocess.run(cmd, check=True)
    if not json_out.exists():
        return {}
    import json
    data = json.loads(json_out.read_text(encoding="utf-8"))
    result = {}
    for item in data:
        base = Path(item["path"]).stem
        result[base] = item.get("text", "") or ""
    return result


# ============================================================
# 主流程
# ============================================================

def main() -> int:
    import argparse
    ap = argparse.ArgumentParser(description="微信语音转文字（含情绪）")
    ap.add_argument("--contact", "--name", action="append", required=True, dest="contacts")
    ap.add_argument("--since", help="Unix 秒或 YYYY-MM-DD HH:MM:SS")
    ap.add_argument("--db-dir", type=Path)
    ap.add_argument("--out", type=Path, default=EXPORTS)
    args = ap.parse_args()

    source = args.db_dir or ed.auto_db_dir()
    if source is None:
        raise RuntimeError("未找到 xwechat_files/*/db_storage，请手动指定 --db-dir")
    print(f"[使用 db_storage] {source}", file=sys.stderr)

    # 得到可读库（必要时解密到临时目录）
    readable, temp = ed.prepare_readable_db(source)
    work = Path(tempfile.mkdtemp(prefix="wxvoice_"))
    insights = {}
    try:
        since = ed.parse_since(args.since)
        all_voices = []
        for contact in args.contacts:
            username, label = ed.resolve_contact(readable, contact)
            table = ed.table_for_user(readable, username)
            c = sqlite3.connect(str(readable / "message" / "message_0.db"))
            rows = c.execute(
                f"SELECT local_id, real_sender_id, create_time, message_content, "
                f"local_type FROM [{table}] WHERE create_time>=? AND local_type=34 ORDER BY create_time",
                (since,),
            ).fetchall()
            c.close()
            for local_id, sender, ts, content, lt in rows:
                raw = ed.decode_content_raw(content)
                if raw and "<voicemsg" in raw:
                    all_voices.append({
                        "contact": label, "username": username, "table": table,
                        "local_id": local_id, "sender_id": sender, "timestamp": ts,
                        "time": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts)),
                        "sender": "我" if sender == 3 else "对方",
                    })
            print(f"[{label}] 语音 {len([v for v in all_voices if v['contact']==label])} 段")

        if not all_voices:
            print("（该时段无语音消息）")
            return 0

        pairs = extract_voice_audio(readable, all_voices, work)
        print(f"已提取 {len(pairs)} 段音频")

        decoder = ensure_silk_decoder()
        ffmpeg = resolve_ffmpeg()
        wavs = []
        for v, silk in pairs:
            wav = work / f"{v['username']}_{v['local_id']}.wav"
            silk_to_wav(silk, wav, decoder, ffmpeg)
            wavs.append(wav)
        print(f"转 wav 完成：{len(wavs)} 段，开始 ASR...")

        asr = run_asr(wavs, work)
        for v, silk in pairs:
            key = v["username"] + "_" + str(v["local_id"])
            text = asr.get(key, "")
            print(f"\n[{v['time']}] {v['contact']} {v['sender']}"
                  f"{'(你)' if v['sender']=='我' else ''}：{text or '（未识别）'}")

        # 回填 jsonl（导出目录里同名最新文件）
        if args.out:
            for contact in args.contacts:
                jl = ed.latest_export(args.out, contact)
                if not jl:
                    continue
                backfill(jl, asr)
        return 0
    finally:
        if temp is not None:
            temp.cleanup()
        # 清理工作目录
        import shutil
        shutil.rmtree(work, ignore_errors=True)


def backfill(jl_path, asr):
    """把 asr 结果写回 jsonl 里对应记录的 voice_text 字段。"""
    import json
    lines = jl_path.read_text(encoding="utf-8").splitlines()
    out = []
    upd = 0
    for line in lines:
        if not line.strip():
            continue
        r = json.loads(line)
        if r.get("content") == "[语音消息]":
            key = r["username"] + "_" + str(r["local_id"])
            t = asr.get(key)
            if t:
                r["voice_text"] = t
                upd += 1
        out.append(json.dumps(r, ensure_ascii=False))
    jl_path.write_text("\n".join(out) + "\n", encoding="utf-8")
    print(f"[回填] {jl_path.name} 更新 {upd} 条语音文本")


if __name__ == "__main__":
    sys.exit(main())
