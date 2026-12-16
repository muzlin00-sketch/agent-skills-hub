# -*- coding: utf-8 -*-
r"""抖音分享链接 → 视频下载 → 音频分离 → 语音转写 本地流水线。

用法:
  python douyin_pipeline.py "<分享文案或链接>" [--out DIR] [--skip-video] [--skip-asr] [--max-seconds N] [--keep-media]

产物（默认落在 %LOCALAPPDATA%\douyin-video-analysis\outputs\<aweme_id>\，可用 --out 覆盖）:
  meta.json       {aweme_id, title, author, duration_ms, download_url, stats}
  video.mp4       原始视频（转写成功且未加 --keep-media 时自动删除；--skip-video 时不下载）
  audio.wav       16kHz 单声道 pcm_s16le（同上，转写成功默认删除）
  transcript.json {"segments":[{"start","end","text"}], "full_text"}
  transcript.txt  每行 [mm:ss] 文本

默认只留文字：转写成功后删掉 video.mp4 与 audio.wav，避免长视频在磁盘上堆几百 MB；
要保留媒体（排查问题、想剪片段）加 --keep-media。转写失败或 --skip-asr 时不删。

退出码: 0 成功；1 失败（中文原因打到 stderr）。
"""
import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# ---------- 运行环境约束 ----------
sys.dont_write_bytecode = True  # 技能目录里不留 __pycache__（共享仓库只放源码）

# ---------- 控制台编码：Windows 管道下 Python 默认按 GBK 输出，统一改 UTF-8 ----------
if not os.environ.get("PYTHONIOENCODING"):
    for _stream in (sys.stdout, sys.stderr):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

# ---------- 固定参数（本机已验证的取值） ----------
DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/140.0.0.0 Safari/537.36"
)
MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
)
DETAIL_MARK = "/aweme/v1/web/aweme/detail/"
DETAIL_WAIT_SECONDS = 30
CHUNK_SECONDS = 60  # SenseVoice 单次输入上限：长音频必须切段，段级时间戳足够用

SCRIPT_DIR = Path(__file__).resolve().parent  # …/skills/douyin-video-analysis/scripts
REPO_ROOT = SCRIPT_DIR.parent.parent.parent  # 上三级 = 仓库根


class PipelineError(Exception):
    """流水线可预期失败：调用方只管打印中文原因并以非 0 退出。"""


def log(msg):
    print(msg, flush=True)


def default_output_root():
    """产物默认写到仓库外：DOUYIN_OUT_DIR > %LOCALAPPDATA%\\douyin-video-analysis\\outputs > ~/.douyin-video-analysis/outputs。

    不落进技能仓库：一条长视频就是几百 MB，堆在共享仓库工作区会污染 git status。
    """
    env = os.environ.get("DOUYIN_OUT_DIR")
    if env:
        return Path(env).expanduser()
    local_appdata = os.environ.get("LOCALAPPDATA")
    if local_appdata:
        return Path(local_appdata) / "douyin-video-analysis" / "outputs"
    return Path.home() / ".douyin-video-analysis" / "outputs"


# ---------- 1. 从分享文案里认出视频 ----------
def parse_share_text(text):
    """返回 (aweme_id 或 None, 'video'/'note'/短链 URL)。

    兼容四种输入：v.douyin.com 短链、www.douyin.com/video/<id>、
    iesdouyin 分享页、?modal_id=<id>，以及纯 19 位作品 id。
    """
    raw = (text or "").strip()
    if not raw:
        raise PipelineError("输入为空：请贴抖音分享文案或链接")

    m = re.search(r"https?://(?:www\.)?iesdouyin\.com/share/(video|note)/(\d+)", raw)
    if m:
        return m.group(2), m.group(1)

    m = re.search(r"https?://(?:www\.)?douyin\.com/video/(\d+)", raw)
    if m:
        return m.group(1), "video"

    m = re.search(r"[?&]modal_id=(\d+)", raw)
    if m:
        return m.group(1), "video"

    m = re.search(r"https?://v\.douyin\.com/[A-Za-z0-9_\-]+/?", raw)
    if m:
        return None, m.group(0)

    m = re.search(r"(?<!\d)(\d{19})(?!\d)", raw)
    if m:
        return m.group(1), "video"

    raise PipelineError(
        "没能从输入里认出抖音链接或作品 ID；请贴整段分享文案，或 https://v.douyin.com/xxx/ 形式的短链"
    )


# ---------- 2. 短链 302 解析 ----------
def resolve_short_link(short_url):
    """跟随 v.douyin.com 的 302，从 Location 里拿作品 id 与类型。"""
    try:
        resp = requests_get(short_url, headers={"User-Agent": MOBILE_UA}, allow_redirects=False, timeout=20)
    except Exception as e:
        raise PipelineError(f"短链请求失败（网络或代理问题）：{e}")

    if resp.status_code in (404, 410):
        raise PipelineError("链接已失效：短链返回 404，作品可能已删除或设为私密")

    loc = resp.headers.get("Location") or ""
    if not loc:
        raise PipelineError(
            f"短链没有跳转（HTTP {resp.status_code}）：链接可能已失效，或分享文案里的短链被截断"
        )

    if "/share/note/" in loc:
        note_id = re.search(r"/share/note/(\d+)", loc)
        raise PipelineError(
            f"这是图文笔记（aweme_id={note_id.group(1) if note_id else '未知'}），不是视频，本流水线不做图文转视频"
        )

    m = re.search(r"/share/video/(\d+)", loc) or re.search(r"/(?:video|note)/(\d+)", loc)
    if not m:
        # 跳到首页/发现页 = 作品不可见
        raise PipelineError(f"短链跳到了非作品页（{loc[:120]}）：链接失效、作品已删除或已设为私密")
    return m.group(1), "video"


def requests_get(url, **kwargs):
    import requests  # 延迟导入：只跑本地文件时可以不走网络依赖

    return requests.get(url, **kwargs)


# ---------- 3. 用系统 Edge 抓 aweme/detail 接口 ----------
def fetch_aweme_detail(aweme_id):
    """桌面 UA + zh-CN 打开视频页，拦截 /aweme/v1/web/aweme/detail/ 的 200 响应。

    同一页会发多次 detail 请求，取第一个带 aweme_detail 的成功响应即可。
    """
    from playwright.sync_api import sync_playwright

    page_url = f"https://www.douyin.com/video/{aweme_id}"
    captured = {}

    try:
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(channel="msedge", headless=True)
            except Exception as e:
                raise PipelineError(f"启动系统 Edge 失败（未做 playwright install，必须用 channel=msedge）：{e}")
            try:
                ctx = browser.new_context(
                    locale="zh-CN", user_agent=DESKTOP_UA, viewport={"width": 1440, "height": 900}
                )
                page = ctx.new_page()

                def on_response(resp):
                    if captured.get("detail") or DETAIL_MARK not in resp.url or resp.status != 200:
                        return
                    try:
                        data = resp.json()
                    except Exception:
                        return
                    detail = data.get("aweme_detail") if isinstance(data, dict) else None
                    if detail:
                        captured["detail"] = detail

                page.on("response", on_response)
                try:
                    page.goto(page_url, wait_until="domcontentloaded", timeout=60000)
                except Exception as e:
                    raise PipelineError(f"打开视频页失败：{e}")

                deadline = time.time() + DETAIL_WAIT_SECONDS
                while not captured.get("detail") and time.time() < deadline:
                    page.wait_for_timeout(500)
            finally:
                try:
                    browser.close()
                except Exception:
                    pass
    except PipelineError:
        raise
    except Exception as e:
        raise PipelineError(f"抓取视频详情失败（浏览器异常）：{e}")

    detail = captured.get("detail")
    if not detail:
        raise PipelineError(
            f"视频页拿不到播放地址：{DETAIL_WAIT_SECONDS}s 内没等到 {DETAIL_MARK} 的成功响应；"
            "作品可能已删除、地区限制、或需要登录/验证"
        )
    return detail


# ---------- 4. 取无水印播放地址 ----------
def collect_play_urls(detail):
    video = detail.get("video") or {}
    urls = []
    for key in ("play_addr", "play_addr_h264"):
        addr = video.get(key) or {}
        for u in addr.get("url_list") or []:
            if u and u not in urls:
                urls.append(u)
    if not urls:
        raise PipelineError("详情里没有可用的播放地址（video.play_addr 为空）")
    return urls


# ---------- 5. 下载 ----------
def download_video(urls, dest):
    headers = {"User-Agent": DESKTOP_UA, "Referer": "https://www.douyin.com/", "Accept": "*/*"}
    errors = []
    part = dest.with_name(dest.name + ".part")
    for idx, url in enumerate(urls, 1):
        try:
            with requests_get(url, headers=headers, stream=True, timeout=(10, 60)) as resp:
                if resp.status_code != 200:
                    errors.append(f"地址{idx} HTTP {resp.status_code}")
                    continue
                total = int(resp.headers.get("Content-Length") or 0)
                got = 0
                next_report = 8 * 1024 * 1024
                with open(part, "wb") as fh:
                    for chunk in resp.iter_content(chunk_size=256 * 1024):
                        if not chunk:
                            continue
                        fh.write(chunk)
                        got += len(chunk)
                        if got >= next_report:
                            pct = f"{got * 100 // total}%" if total else "?"
                            log(f"  下载中 {got / 1048576:.1f}MB / {total / 1048576:.1f}MB ({pct})")
                            next_report += 8 * 1024 * 1024
            # 太小的响应通常是错误页或 403 文本
            if got < 100 * 1024:
                errors.append(f"地址{idx} 只下到 {got} 字节")
                part.unlink(missing_ok=True)
                continue
            os.replace(part, dest)
            return url, got
        except Exception as e:
            errors.append(f"地址{idx} {type(e).__name__}: {e}")
            part.unlink(missing_ok=True)
    raise PipelineError(
        "视频下载失败（播放地址有时效，或需要登录）：" + "；".join(errors)
    )


# ---------- 6. ffmpeg ----------
def ffmpeg_path():
    """ffmpeg 只认 PATH 与环境变量 FFMPEG_PATH：技能是给别人用的，不内置任何本机盘符。"""
    env = os.environ.get("FFMPEG_PATH")
    if env:
        if os.path.isfile(env):
            return env
        raise PipelineError(f"环境变量 FFMPEG_PATH 指向的文件不存在：{env}")
    found = shutil.which("ffmpeg")
    if found:
        return found
    raise PipelineError(
        "找不到 ffmpeg：请把 ffmpeg 加入 PATH，或设置环境变量 FFMPEG_PATH 指向 ffmpeg.exe（Windows 装法：winget install Gyan.FFmpeg）"
    )


def ffprobe_path(ffmpeg):
    found = shutil.which("ffprobe")
    if found:
        return found
    sibling = Path(ffmpeg).with_name("ffprobe.exe")
    return str(sibling) if sibling.exists() else None


def run_ffmpeg(args, what):
    cmd = [ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-y", *args]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip()[-800:]
        raise PipelineError(f"{what}失败（ffmpeg 退出码 {proc.returncode}）：{err}")


def probe_duration(path):
    """优先 ffprobe，退化为解析 ffmpeg -i 的 Duration 行。"""
    ff = ffmpeg_path()
    fp = ffprobe_path(ff)
    if fp:
        proc = subprocess.run(
            [fp, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
            capture_output=True,
        )
        try:
            return float(proc.stdout.decode("utf-8", "replace").strip())
        except ValueError:
            pass
    proc = subprocess.run([ff, "-hide_banner", "-i", str(path)], capture_output=True)
    text = proc.stderr.decode("utf-8", "replace")
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    if not m:
        raise PipelineError(f"读不出媒体时长：{path}")
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def extract_audio(video, wav, max_seconds=None):
    args = ["-i", str(video)]
    if max_seconds:
        args += ["-t", str(max_seconds)]
    args += ["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav)]
    run_ffmpeg(args, "分离音频")


def truncate_video(video, seconds):
    """--max-seconds：把 video.mp4 本身也截断（先抽音频再截，保证音频精确）。"""
    tmp = video.with_name("video.trunc.mp4")
    run_ffmpeg(["-i", str(video), "-t", str(seconds), "-c", "copy", "-movflags", "+faststart", str(tmp)],
               f"截断视频到 {seconds}s")
    os.replace(tmp, video)


# ---------- 7. SenseVoice 转写 ----------
def resolve_model_dir():
    """模型目录只认 ASR_MODEL_DIR 与仓库配置键 models.sensevoice-small，不内置本机路径。"""
    env = os.environ.get("ASR_MODEL_DIR")
    if env:
        return env
    tool_lib = REPO_ROOT / "tools" / "lib"
    if tool_lib.is_dir():
        sys.path.insert(0, str(tool_lib))
        try:
            from tool_paths import require_config

            return require_config("models.sensevoice-small")
        except Exception:
            pass
        finally:
            try:
                sys.path.remove(str(tool_lib))
            except ValueError:
                pass
    raise PipelineError(
        "找不到 SenseVoiceSmall 模型：请设置环境变量 ASR_MODEL_DIR 指向模型目录，"
        "或在本机配置里登记 models.sensevoice-small（仓库 tools/lib 的 require_config）"
    )


def load_asr_model():
    model_dir = resolve_model_dir()
    if not os.path.isdir(model_dir):
        raise PipelineError(f"找不到 SenseVoiceSmall 模型目录：{model_dir}（可设环境变量 ASR_MODEL_DIR 覆盖）")

    import torch
    from funasr import AutoModel

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    log(f"  加载 SenseVoiceSmall（device={device}）…")
    try:
        return AutoModel(model=model_dir, trust_remote_code=True, disable_update=True, device=device)
    except Exception as e:
        raise PipelineError(f"加载语音模型失败：{e}")


def clean_asr_text(raw):
    text = re.sub(r"<\|[^|]*\|>", "", raw or "")
    return re.sub(r"\s+", " ", text).strip()


def transcribe(wav, max_seconds=None):
    """按 CHUNK_SECONDS 切片转写，时间戳 = 段起点 + 段内区间。"""
    duration = probe_duration(wav)
    if max_seconds:
        duration = min(duration, float(max_seconds))
    if duration <= 0:
        raise PipelineError("音频时长为 0，无法转写")

    model = load_asr_model()
    total_chunks = int(math.ceil(duration / CHUNK_SECONDS))
    segments = []
    tmpdir = tempfile.mkdtemp(prefix="dy_asr_")
    try:
        for i in range(total_chunks):
            start = i * CHUNK_SECONDS
            length = min(CHUNK_SECONDS, duration - start)
            if length <= 0.2:
                break
            seg_path = os.path.join(tmpdir, f"seg_{i:04d}.wav")
            run_ffmpeg(
                ["-ss", f"{start:.3f}", "-t", f"{length:.3f}", "-i", str(wav), "-c", "copy", seg_path],
                f"切片 #{i}",
            )
            try:
                res = model.generate(input=seg_path, language="zh", use_itn=True)
                raw = res[0].get("text", "") if res else ""
            except Exception as e:
                raise PipelineError(f"第 {i + 1}/{total_chunks} 段转写失败：{e}")
            text = clean_asr_text(raw)
            log(f"  转写 {i + 1}/{total_chunks} 段（{start / 60:.1f}min）{('→ ' + text[:40]) if text else '→（无语音）'}")
            if text:
                segments.append({"start": round(start, 2), "end": round(start + length, 2), "text": text})
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    if not segments:
        raise PipelineError("转写结果为空：整段音频没识别出语音（可能只有配乐，或音频本身无声）")
    return segments


# ---------- 8. 输出 ----------
def fmt_ts(seconds):
    m = int(seconds // 60)
    s = int(round(seconds % 60))
    if s == 60:
        m, s = m + 1, 0
    return f"{m:02d}:{s:02d}"


def write_json(path, obj):
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2)


def human_size(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f}{unit}" if unit == "B" else f"{n:.1f}{unit}"
        n /= 1024.0
    return f"{n:.1f}GB"


def drop_media(out_dir, media_paths):
    """转写成功后清掉大文件；transcript 不可用就一个字节都不删。

    调用点只在「转写已成功落盘」之后：转写抛异常、被中断、或 --skip-asr 都走不到这里，
    这样用户永远不用为了拿回视频重新下载。
    """
    tj = out_dir / "transcript.json"
    try:
        data = json.loads(tj.read_text(encoding="utf-8"))
    except Exception as exc:
        log(f"  跳过清理：transcript.json 读不出来（{exc}），保留视频与音频")
        return
    if not data.get("segments"):
        log("  跳过清理：transcript.json 的 segments 为空，保留视频与音频")
        return

    removed = []
    for path in media_paths:
        if path.exists():
            size = path.stat().st_size
            path.unlink()
            removed.append(f"{path.name}（{human_size(size)}）")
    if removed:
        log("  已删除中间大文件：" + "、".join(removed) + "；需要保留请加 --keep-media")
    else:
        log("  没有可清理的中间文件（video.mp4 / audio.wav 已不存在）")


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="抖音分享链接 → 视频下载 → 音频分离 → 语音转写",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog='示例: python douyin_pipeline.py "6.17 复制打开抖音… https://v.douyin.com/xxxx/ …" --max-seconds 180',
    )
    parser.add_argument("share", help="分享文案或链接（整段粘贴即可）")
    parser.add_argument("--out", default=None, help="输出目录（默认 %%LOCALAPPDATA%%\\douyin-video-analysis\\outputs\\<aweme_id>）")
    parser.add_argument("--skip-video", action="store_true", help="不下载视频，复用输出目录里已有的 video.mp4")
    parser.add_argument("--skip-asr", action="store_true", help="不转写，只下载视频并分离音频")
    parser.add_argument("--max-seconds", type=int, default=None, help="只处理前 N 秒（视频与转写都截断）")
    parser.add_argument("--keep-media", action="store_true", help="转写成功后保留 video.mp4 与 audio.wav（默认删除）")
    args = parser.parse_args(argv)

    if args.max_seconds is not None and args.max_seconds <= 0:
        raise PipelineError("--max-seconds 必须是正整数")

    t_begin = time.time()
    aweme_id, kind = parse_share_text(args.share)

    if aweme_id is None:
        log(f"[1/5] 解析短链 {kind}")
        aweme_id, kind = resolve_short_link(kind)
    else:
        log(f"[1/5] 识别到作品 id {aweme_id}")
    if kind == "note":
        raise PipelineError(f"这是图文笔记（aweme_id={aweme_id}），本流水线只处理视频")

    out_dir = Path(args.out).expanduser() if args.out else default_output_root() / aweme_id
    video_path = out_dir / "video.mp4"
    # 先校验再建目录：--skip-video 却找不到 mp4 时不要留下一个空目录
    if args.skip_video and (not video_path.exists() or video_path.stat().st_size == 0):
        raise PipelineError(f"--skip-video 但输出目录里没有可用的 video.mp4：{video_path}")
    out_dir.mkdir(parents=True, exist_ok=True)
    log(f"  输出目录: {out_dir}")

    # 视频
    detail = {}
    play_url = ""
    if args.skip_video:
        log(f"[2/5] 跳过下载，复用已有 video.mp4（{human_size(video_path.stat().st_size)}）")
        log("  提示: --skip-video 不访问视频页，meta.json 的标题/作者/download_url 会是空值")
    else:
        log(f"[2/5] 抓取播放地址 https://www.douyin.com/video/{aweme_id}")
        detail = fetch_aweme_detail(aweme_id)
        urls = collect_play_urls(detail)
        log(f"[3/5] 下载视频（{len(urls)} 个候选地址）")
        play_url, size = download_video(urls, video_path)
        log(f"  已保存 {video_path.name}（{human_size(size)}）")

    audio_path = out_dir / "audio.wav"
    if not (args.skip_video and audio_path.exists() and audio_path.stat().st_size > 0):
        log("[4/5] 分离音频 16kHz 单声道 wav")
        extract_audio(video_path, audio_path, args.max_seconds)
        log(f"  已生成 {audio_path.name}（{human_size(audio_path.stat().st_size)}）")
    else:
        log("[4/5] 复用已有 audio.wav")

    # --max-seconds：视频本体也截断（音频已按 N 秒抽出，再截视频以免留下整片）
    if args.max_seconds and not args.skip_video:
        vdur = probe_duration(video_path)
        if vdur > args.max_seconds + 1:
            truncate_video(video_path, args.max_seconds)
            log(f"  已截断 video.mp4 到 {args.max_seconds}s（原 {vdur:.1f}s）")
    elif args.max_seconds and args.skip_video:
        log("  提示: --skip-video 未截断视频，meta.json 记完整时长，转写只覆盖前 N 秒")

    # 元数据：duration_ms 取处理后的真实视频时长，保证与 audio.wav 时长能对齐核对
    meta = {
        "aweme_id": aweme_id,
        "title": (detail.get("desc") or "").strip(),
        "author": ((detail.get("author") or {}).get("nickname") or "").strip(),
        "duration_ms": int(round(probe_duration(video_path) * 1000)),
        "download_url": play_url,
    }
    if detail.get("statistics"):
        meta["stats"] = detail["statistics"]
    write_json(out_dir / "meta.json", meta)

    if args.skip_asr:
        log("[5/5] --skip-asr：跳过转写")
    else:
        log("[5/5] 语音转写")
        segments = transcribe(audio_path, args.max_seconds)
        full_text = "".join(seg["text"] for seg in segments)
        write_json(out_dir / "transcript.json", {"segments": segments, "full_text": full_text})
        with open(out_dir / "transcript.txt", "w", encoding="utf-8") as fh:
            for seg in segments:
                fh.write(f"[{fmt_ts(seg['start'])}] {seg['text']}\n")
        log(f"  转写完成：{len(segments)} 段 / {len(full_text)} 字")
        if not args.keep_media:
            # 默认只留文字：转写已成功落盘，才允许删媒体
            drop_media(out_dir, [video_path, audio_path])

    # 收尾摘要：只列实际存在的文件（默认策略下 video/audio 已被删除）
    vdur = probe_duration(video_path) if video_path.exists() else None
    adur = probe_duration(audio_path) if audio_path.exists() else None
    log("")
    log("=== 完成 ===")
    log(f"目录: {out_dir}")
    for name in ("meta.json", "video.mp4", "audio.wav", "transcript.json", "transcript.txt"):
        p = out_dir / name
        if p.exists():
            log(f"  {name:<16}{human_size(p.stat().st_size)}（{p.stat().st_size} 字节）")
    if vdur is not None and adur is not None:
        log(f"视频时长: {vdur:.1f}s  音频时长: {adur:.1f}s")
    elif vdur is not None:
        log(f"视频时长: {vdur:.1f}s（audio.wav 已删）")
    else:
        log("视频与音频已按默认策略删除，需要媒体文件时重跑并加 --keep-media")
    log(f"耗时: {time.time() - t_begin:.1f}s")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except PipelineError as exc:
        print(f"错误: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
    except KeyboardInterrupt:
        print("错误: 已被用户中断", file=sys.stderr, flush=True)
        sys.exit(130)
    except Exception as exc:  # 兜底：任何未预期异常也要有中文原因和非 0 退出
        import traceback

        traceback.print_exc()
        print(f"错误: 未预期的异常（{type(exc).__name__}: {exc}）", file=sys.stderr, flush=True)
        sys.exit(1)
