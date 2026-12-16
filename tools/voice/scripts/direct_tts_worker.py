# -*- coding: utf-8 -*-
"""
IndexTTS2 直调 worker（跳过 Gradio 服务）

模型在独立 Python 进程加载一次，之后通过文件队列逐条生成：
- 扫描 QUEUE_DIR 下的 *.job（JSON），单进程顺序执行
- 成功写 *.done（含显存统计），失败写 *.err，然后删除任务文件
- 模型加载完成后写 READY_FILE，方便调用方轮询
- 队列目录出现 stop 文件时优雅退出

显存保护（防卡死核心）：
- 每个任务记录 allocated/reserved/peak/free，写进 .done 供监控
- 任务开始前检查剩余显存，不足 2GB 先 empty_cache 重试一次，仍不足则跳过该句并写 .err（不硬跑导致驱动崩溃/电脑卡死）
- 每句结束后对比 reserved 是否回落，连续不回落则输出疑似泄漏告警
- 启动时清理上一次崩溃残留的 *.job.lock

单例保护（2026-09-18 根治，防"两个 worker 同时加载模型把 12GB 卡占满、整机卡死"）：
- **本进程自己独占 127.0.0.1:<TTS_SINGLETON_PORT>**（默认 8731）。绑不上就立刻退出——
  互斥由操作系统保证、进程死亡时自动释放，不依赖任何"锁文件里的 PID 还活着吗"的推断；
- 加载前写 `loading.json`（含 pid/phase/心跳），周期性刷新到就绪为止，
  这样客户端在"模型加载中的 3-6 分钟"里也能看到"已有 worker"，不会再拉第二个；
- 退出时只清理**属于自己 pid** 的标记文件，避免误删后来者的 ready.json；
- 若启动时发现 `disabled`（显式停止）标记，直接退出：停止之后任何残留客户端都拉不起新 worker。

配置口径（全部走 config/registry.json，脚本里不再自带一份默认值）：
- 运行目录 `BASE` = 配置键 `paths.tts-state`（环境变量 `TTS_DIRECT_DIR`），未配时落
  `~/.codex/tmp/tts_direct`。**QUEUE_DIR / READY_FILE / LOG_FILE / loading.json / disabled
  都是从 BASE 派生的实现细节，由 TTS_DIRECT_DIR 决定，不接受单独配置**——它们不是「这台机器
  装在哪」这类机器事实，登记进注册表只会多一处能改坏队列布局的旋钮。
- 阈值类（空闲退出、显存护栏、泄漏判定）是 `runtime.tts-*` 键；环境变量名即注册表 `env` 字段。
"""
import gc
import json
import os
import socket
import sys
import threading
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

# 模型目录只认配置键 models.indextts2.latest（环境变量 INDEXTTS2_MODEL_DIR）；INDEXTTS2_DIR 在注册表里是安装根键
# models.indextts2.home，不是模型目录——历史上被当模型目录用过，现已分开，别再混用。
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "tools", "lib"))
try:
    from tool_paths import tool_path, require_config
except Exception:  # 共享库暂不可用时回退到内置默认
    def tool_path(_dotted, fallback=None):
        return fallback

    def require_config(dotted):
        raise RuntimeError(f"共享配置内核不可用，无法解析 {dotted}；请确认仓库 tools/lib/tool_paths.py 存在")

def cfg(dotted):
    """按注册表取一个配置值；键缺失或取不到时返回 None，交给调用处决定默认。"""
    try:
        return tool_path(dotted, None)
    except Exception:
        return None


def cfg_int(dotted, fallback):
    """阈值类取值：注册表默认值就是口径来源，这里只兜「读不到配置」的极端情况。"""
    value = cfg(dotted)
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return fallback


def cfg_float(dotted, fallback):
    value = cfg(dotted)
    try:
        return float(value)
    except (TypeError, ValueError):
        return fallback


def cfg_bool(dotted, fallback=True):
    """布尔开关：注册表 type=boolean 会解析成布尔；兜底再认一次 1/0、true/false 这类文本。"""
    value = cfg(dotted)
    if isinstance(value, bool):
        return value
    if value is None:
        return fallback
    return str(value).strip().lower() not in ("0", "false", "no", "off")


# 模型目录：配置键 models.indextts2.latest（环境变量 INDEXTTS2_MODEL_DIR）
INDEX_DIR = cfg("models.indextts2.latest") or require_config("models.indextts2.latest")
# 运行目录：配置键 paths.tts-state（环境变量 TTS_DIRECT_DIR）；未配时落在用户主目录下，不写死用户名
TTS_BASE = cfg("paths.tts-state") or os.path.join(os.path.expanduser("~"), ".codex", "tmp", "tts_direct")
# 以下四个路径全部由 TTS_BASE 派生，不接受单独配置（见文件头「配置口径」）
QUEUE_DIR = os.path.join(TTS_BASE, "queue")
READY_FILE = os.path.join(TTS_BASE, "ready.json")
LOG_FILE = os.path.join(TTS_BASE, "worker.log")
LOADING_FILE = cfg("runtime.tts-loading-file") or os.path.join(TTS_BASE, "loading.json")
# —— 单例保护：进程级互斥的权威来源是本进程独占的 TCP 端口（OS 保证互斥、进程死亡自动释放）——
SINGLETON_PORT = cfg_int("runtime.tts-singleton-port", 8731)
DISABLED_FLAG = os.path.join(TTS_BASE, "disabled")
_STARTED_AT = time.time()
_singleton_sock = None
_loading_stop = None

# 显存保护阈值（MB，基于 nvidia-smi 的真实空闲量；取值与默认值都在 config/registry.json 的 runtime.tts-* 键）
# 用户口径（2026-09-19）：**本机允许本次运行最多占用 10GB 显存**（整卡 12282MB，
# 余下约 2GB 留给桌面/dwm/浏览器）。worker 自身 reserved≈6.1GB、峰值≈7.5GB，本来就在预算内；
# 因此"跳过句子"的门槛不应设在 3000MB（那样会把正常余量误判成不足、白白跳过），
# 只需保留**最小安全垫**：整卡剩余低于 HARD_FLOOR 才跳过，避免驱动把显存溢出到内存导致整机卡顿。
WARN_FREE_MB = cfg_float("runtime.tts-warn-free-mb", 4000.0)            # 低于此值：先清缓存重试一次
FAIL_FREE_MB = cfg_float("runtime.tts-fail-free-mb", 1500.0)            # 低于此值：跳过该句（最小安全垫）
MID_WARN_FREE_MB = cfg_float("runtime.tts-mid-warn-free-mb", 2000.0)    # 生成中低于此值：告警
LEAK_DELTA_MB = cfg_float("runtime.tts-leak-delta-mb", 400.0)
HARD_RESERVED_MB = cfg_float("runtime.tts-hard-reserved-mb", 9500.0)    # 10GB 预算下的 reserved 上限
LEAK_RESTART_AFTER = cfg_int("runtime.tts-leak-restart-after", 3)
# 空闲自动退出（秒）：队列连续空闲达到该时长即退出释放显存，下次调用自动拉起
IDLE_EXIT_SECONDS = cfg_float("runtime.tts-idle-exit-sec", 600.0)

# 治本：expandable_segments 让 torch 缓存分配器及时把大块显存归还驱动，
# 避免 reserved 逐句上涨（曾观测 6361→6403MB 持续爬升导致整卡占满）
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")


def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    # 无论 stdio 是否被丢弃，日志都落盘（诊断显存/泄漏必需）
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def acquire_singleton():
    """独占单例端口。绑不上说明已有 worker（加载中或运行中）→ 立刻退出，绝不重复加载模型。

    为什么用端口而不是锁文件：锁文件里的 PID 只能"推断"持有者是否还活着，
    而"客户端被杀"与"worker 还活着"会同时成立（历史事故根因）；
    端口的持有者是 worker 本体，进程一死 OS 立刻释放，不存在推断错误。
    """
    global _singleton_sock
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    # 刻意不设 SO_REUSEADDR：Windows 下它允许两个进程绑同一端口，单例就形同虚设
    try:
        s.bind(("127.0.0.1", SINGLETON_PORT))
        s.listen(16)
    except OSError as e:
        log(f"单例端口 {SINGLETON_PORT} 已被占用（已有 worker 在加载或运行中）：{e}")
        log("本进程退出，避免两个 worker 同时把模型加载进显存（会占满显卡导致整机卡死）")
        sys.exit(9)
    _singleton_sock = s

    def _acceptor():
        # 只作为"worker 存活"探针：接受后立即关闭，不占用 backlog
        while True:
            try:
                conn, _ = s.accept()
                try:
                    conn.close()
                except OSError:
                    pass
            except OSError:
                return

    threading.Thread(target=_acceptor, daemon=True).start()
    log(f"已独占单例端口 127.0.0.1:{SINGLETON_PORT}（本进程是唯一 worker）")


def write_loading(phase):
    """写加载中/就绪标记（含心跳时间），客户端据此判断"已有 worker，别再来一个"。"""
    try:
        with open(LOADING_FILE, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "pid": os.getpid(),
                    "phase": phase,
                    "started_at": _STARTED_AT,
                    "updated_at": time.time(),
                    "singleton_port": SINGLETON_PORT,
                },
                f,
            )
    except OSError:
        pass


def start_loading_heartbeat():
    """加载模型期间周期刷新 loading.json 心跳（进程还在，只是还没就绪）。"""
    global _loading_stop
    _loading_stop = threading.Event()

    def _beat():
        while not _loading_stop.is_set():
            write_loading("loading")
            _loading_stop.wait(2)

    threading.Thread(target=_beat, daemon=True).start()


def cleanup_own_markers():
    """退出时只清理属于自己 pid 的标记，避免误删后来者的 ready.json / loading.json。"""
    if _loading_stop is not None:
        _loading_stop.set()
    for p in (READY_FILE, LOADING_FILE):
        try:
            with open(p, "r", encoding="utf-8") as f:
                if int(json.load(f).get("pid", -1)) != os.getpid():
                    continue
        except Exception:
            # 读不出 pid（文件损坏/不存在）时保守处理：只删加载标记，ready 标记按老行为删
            if p == LOADING_FILE:
                continue
        try:
            os.remove(p)
        except OSError:
            pass


def vram_info():
    """返回当前显存统计（MB）。无 CUDA 时返回 None。"""
    try:
        import torch

        if not torch.cuda.is_available():
            return None
        total = torch.cuda.get_device_properties(0).total_memory / 1e6
        allocated = torch.cuda.memory_allocated() / 1e6
        reserved = torch.cuda.memory_reserved() / 1e6
        peak = torch.cuda.max_memory_allocated() / 1e6
        return {
            "total_mb": round(total, 1),
            "allocated_mb": round(allocated, 1),
            "reserved_mb": round(reserved, 1),
            "peak_mb": round(peak, 1),
            "free_mb": round(total - reserved, 1),
        }
    except Exception:
        return None


def gpu_real_free_mb():
    """nvidia-smi 的真实空闲显存（MB），失败时回退 torch 统计。"""
    try:
        import subprocess

        # CREATE_NO_WINDOW：避免每次任务前显存检查弹出控制台窗口
        creationflags = subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0
        out = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=memory.used,memory.total",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=8,
            creationflags=creationflags,
        )
        used, total = [float(x) for x in out.stdout.strip().split(",")]
        return total - used
    except Exception:
        info = vram_info()
        return info["free_mb"] if info else None


def check_vram_before_job():
    """任务开始前显存保护。返回 None 表示通过，否则返回错误信息。"""
    import torch

    free_mb = gpu_real_free_mb()
    if free_mb is None:
        return None
    if free_mb >= WARN_FREE_MB:
        return None
    log(f"[显存] 整卡剩余仅 {free_mb:.0f}MB < {WARN_FREE_MB:.0f}MB，先清缓存重试一次")
    torch.cuda.empty_cache()
    time.sleep(2)
    free_mb = gpu_real_free_mb()
    if free_mb >= FAIL_FREE_MB:
        return None
    return (
        f"整卡显存不足（剩余 {free_mb:.0f}MB < {FAIL_FREE_MB:.0f}MB），跳过该句避免卡死。"
        "可尝试降低参考音频时长（20-30s 以内），或稍等显存释放后重试"
    )


def start_mid_watch():
    """生成中每 5s 检查一次真实空闲显存，过低时输出告警（不中断推理）。"""
    import threading

    stop_evt = threading.Event()

    def _watch():
        while not stop_evt.is_set():
            free_mb = gpu_real_free_mb()
            if free_mb is not None and free_mb < MID_WARN_FREE_MB:
                log(f"[显存警告] 生成中整卡仅剩 {free_mb:.0f}MB，接近占满，速度会明显变慢")
            stop_evt.wait(5)

    t = threading.Thread(target=_watch, daemon=True)
    t.start()
    return stop_evt


def main():
    os.chdir(INDEX_DIR)
    sys.path.insert(0, INDEX_DIR)
    os.makedirs(QUEUE_DIR, exist_ok=True)
    os.makedirs(os.path.dirname(READY_FILE), exist_ok=True)

    # 0) 显式停止后拒绝启动：用户执行 stop 之后，任何残留客户端都不该把 worker 拉起来
    if os.path.exists(DISABLED_FLAG):
        log("检测到 disabled（显式停止）标记，拒绝启动；如需恢复请先 tts.mjs start")
        sys.exit(10)
    # 1) 先抢单例端口再加载模型：这一步是"绝不重复加载"的硬保证
    acquire_singleton()
    # 2) 写加载中标记 + 心跳，让客户端在 3-6 分钟加载窗口里也能看到"已有 worker"
    write_loading("loading")
    start_loading_heartbeat()
    log(f"loading.json 已写（pid={os.getpid()}，心跳 2s）")

    # 清理上次崩溃残留的 .lock（任务文件由客户端重新提交/跳过）
    # 清理历史 .done/.err（超过 2 天），防止队列目录无限膨胀
    import time as _t
    cutoff = _t.time() - 2 * 86400
    for f in os.listdir(QUEUE_DIR):
        if f.endswith((".job.done", ".job.err")):
            try:
                if os.path.getmtime(os.path.join(QUEUE_DIR, f)) < cutoff:
                    os.remove(os.path.join(QUEUE_DIR, f))
            except OSError:
                pass

    for f in os.listdir(QUEUE_DIR):
        if f.endswith(".job.lock"):
            try:
                os.remove(os.path.join(QUEUE_DIR, f))
                log(f"清理崩溃残留锁: {f}")
            except OSError:
                pass

    log(f"chdir -> {INDEX_DIR}")
    import inspect
    from indextts.infer_v2 import IndexTTS2

    log("正在加载模型（首次约 3-6 分钟）...")
    init_params = set(inspect.signature(IndexTTS2.__init__).parameters)
    init_kwargs = {
        "cfg_path": "checkpoints/config.yaml",
        "model_dir": "checkpoints",
        "use_fp16": True,
        "use_cuda_kernel": True,
    }
    if "disable_memory_cleanup" in init_params:
        init_kwargs["disable_memory_cleanup"] = True
    if "use_accel" in init_params:
        init_kwargs["use_accel"] = False
    if "use_torch_compile" in init_params:
        init_kwargs["use_torch_compile"] = False
    tts = IndexTTS2(**init_kwargs)

    write_loading("ready")
    if _loading_stop is not None:
        _loading_stop.set()
    with open(READY_FILE, "w", encoding="utf-8") as f:
        json.dump({"pid": os.getpid(), "ready_at": time.time(), "queue_dir": QUEUE_DIR}, f)
    log(f"模型就绪，PID={os.getpid()}，开始监听 {QUEUE_DIR}")

    import torch

    # 模型加载后先清一遍缓存，让 reserved 基线落在稳定值（避免把加载期噪声算成泄漏）
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    baseline_reserved = None  # 记录每句结束后 reserved 的最低值，用于泄漏检测
    leak_streak = 0
    stop_file = os.path.join(QUEUE_DIR, "stop")
    idle_since = None

    while True:
        if os.path.exists(stop_file):
            log("收到 stop 标记，退出")
            try:
                os.remove(stop_file)
            except OSError:
                pass
            break
        try:
            jobs = sorted(
                [p for p in os.listdir(QUEUE_DIR) if p.endswith(".job") and not p.endswith(".lock")]
            )
        except FileNotFoundError:
            jobs = []
        if not jobs:
            if idle_since is None:
                idle_since = time.time()
            elif time.time() - idle_since >= IDLE_EXIT_SECONDS:
                log(f"队列空闲 {IDLE_EXIT_SECONDS:.0f}s 自动退出（释放显存），下次调用自动拉起")
                break
            time.sleep(1)
            continue
        idle_since = None

        name = jobs[0]
        job_path = os.path.join(QUEUE_DIR, name)
        lock_path = job_path + ".lock"
        try:
            os.rename(job_path, lock_path)
        except OSError:
            time.sleep(1)
            continue

        vram_stats = None
        try:
            with open(lock_path, "r", encoding="utf-8") as f:
                job = json.load(f)
            jid = job.get("id", name)
            ref = job["ref"]
            text = job["text"]
            out = job["out"]
            if not os.path.exists(ref):
                raise FileNotFoundError(f"参考音频不存在: {ref}")

            guard_err = check_vram_before_job()
            if guard_err:
                raise RuntimeError(guard_err)

            log(f"[{jid}] 开始生成（{len(text)} 字）...")
            if torch.cuda.is_available():
                torch.cuda.reset_peak_memory_stats()
            t0 = time.perf_counter()
            watch_stop = start_mid_watch() if torch.cuda.is_available() else None

            kwargs = {}
            if job.get("vec"):
                kwargs["emo_vector"] = [float(x) for x in job["vec"]]
            if job.get("emo_ref") and os.path.exists(job["emo_ref"]):
                kwargs["emo_audio_prompt"] = job["emo_ref"]
                kwargs["emo_alpha"] = float(job.get("emo_alpha", 1.0))
            kwargs["top_k"] = int(job.get("top_k", 30))
            kwargs["top_p"] = float(job.get("top_p", 0.8))
            kwargs["temperature"] = float(job.get("temperature", 0.8))
            kwargs["max_text_tokens_per_segment"] = int(job.get("max_text_tokens_per_segment", 120))

            try:
                tts.infer(ref, text, out, **kwargs)
            except torch.cuda.OutOfMemoryError:
                torch.cuda.empty_cache()
                raise RuntimeError("CUDA 显存不足(OOM)，已清缓存；请检查参考音频长度或降低参考时长后重试")
            finally:
                if watch_stop is not None:
                    watch_stop.set()

            secs = time.perf_counter() - t0
            if not os.path.exists(out):
                raise RuntimeError(f"生成结束但输出文件不存在: {out}")

            # 关键：句后归还 torch 缓存分配器占用的显存，防止同参考连续配音时显存囤积
            if torch.cuda.is_available():
                gc.collect()
                torch.cuda.empty_cache()
            if cfg_bool("runtime.tts-clear-ref-cache", True):
                # 再清掉参考音频条件缓存（live 张量），彻底回到模型基线，最大化余量
                for _attr in (
                    "cache_spk_cond",
                    "cache_s2mel_style",
                    "cache_s2mel_prompt",
                    "cache_spk_audio_prompt",
                    "cache_emo_cond",
                    "cache_emo_audio_prompt",
                    "cache_mel",
                ):
                    try:
                        setattr(tts, _attr, None)
                    except Exception:
                        pass
                gc.collect()
                torch.cuda.empty_cache()
            vram_stats = vram_info()
            done = {"id": jid, "status": "ok", "out": out, "seconds": round(secs, 2)}
            if vram_stats:
                done["vram"] = vram_stats
                if baseline_reserved is None or vram_stats["reserved_mb"] < baseline_reserved:
                    baseline_reserved = vram_stats["reserved_mb"]
                delta = vram_stats["reserved_mb"] - baseline_reserved
                done["vram_delta_mb"] = round(delta, 1)
                if delta > LEAK_DELTA_MB:
                    leak_streak += 1
                    log(
                        f"[显存] 警告：句后 reserved {vram_stats['reserved_mb']:.0f}MB 高于基线 "
                        f"{baseline_reserved:.0f}MB（+{delta:.0f}MB），连续 {leak_streak} 次，疑似泄漏"
                    )
                    if leak_streak >= LEAK_RESTART_AFTER:
                        log(f"[显存] 连续 {LEAK_RESTART_AFTER} 句未回落，强制清理并复查")
                        gc.collect()
                        torch.cuda.empty_cache()
                        info2 = vram_info()
                        if info2 and info2["reserved_mb"] > HARD_RESERVED_MB:
                            r2 = info2["reserved_mb"]
                            log(f"[显存] reserved {r2:.0f}MB 超过硬上限 {HARD_RESERVED_MB:.0f}MB，写重启标记并退出（下次调用自动拉起新 worker）")
                            with open(os.path.join(QUEUE_DIR, "restart"), "w", encoding="utf-8") as rf:
                                rf.write("restart")
                            os._exit(3)
                else:
                    leak_streak = 0
            with open(lock_path.replace(".lock", ".done"), "w", encoding="utf-8") as f:
                json.dump(done, f, ensure_ascii=False)
            log(f"[{jid}] 完成，耗时 {secs:.1f}s -> {out}")
            if vram_stats:
                log(
                    f"[显存] alloc={vram_stats['allocated_mb']:.0f}MB "
                    f"reserved={vram_stats['reserved_mb']:.0f}MB "
                    f"peak={vram_stats['peak_mb']:.0f}MB "
                    f"free={vram_stats['free_mb']:.0f}MB"
                )
        except Exception as e:
            log(f"[{jid}] 失败: {e}")
            try:
                with open(lock_path.replace(".lock", ".err"), "w", encoding="utf-8") as f:
                    json.dump(
                        {"id": jid, "status": "error", "error": str(e), "vram": vram_info()},
                        f,
                        ensure_ascii=False,
                    )
            except Exception:
                pass
            if torch.cuda.is_available():
                try:
                    torch.cuda.empty_cache()
                except Exception:
                    pass
        finally:
            try:
                os.remove(lock_path)
            except OSError:
                pass

    # 退出前清理就绪/加载标记，避免调用方误判 worker 存活（只删属于自己 pid 的）
    cleanup_own_markers()
    log("worker 已退出（单例端口已随进程释放）")


if __name__ == "__main__":
    if "--help" in sys.argv or "-h" in sys.argv:
        print(__doc__)
        sys.exit(0)
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        log(f"worker 异常退出: {e}")
        try:
            with open(READY_FILE + ".err", "w", encoding="utf-8") as f:
                json.dump({"error": str(e)}, f, ensure_ascii=False)
        except Exception:
            pass
        cleanup_own_markers()
        sys.exit(1)
