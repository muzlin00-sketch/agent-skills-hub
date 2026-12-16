# -*- coding: utf-8 -*-
r"""SenseVoiceSmall 本地 ASR：转写音频文本 + 情绪标签。

用法:
  python asr_transcribe.py <音频1> [音频2 ...] [--json <out.json>]

模型目录/设备用环境变量覆盖（缺省读配置键 models.sensevoice-small）:
  ASR_MODEL_DIR  覆盖 models.sensevoice-small（未配置时报带引导的错，不猜路径）
  ASR_DEVICE     默认自动选 cuda:0，无可用 GPU 时回退 cpu

说明:
  - 输入为常见可解码音频(wav/mp3/m4a/flac 等)；非标准容器(如微信/QQ .silk、AMR)
    funasr 通常读不了，程序会提示"非标准容器"，一般要先用外部工具转成 wav 再识别，
    本脚本不做格式转换。
  - 传 --json 时结果写入 json 数组，每项 {file, path, status, text, emotion, error}。
"""
import os, sys, re, json

os.environ.setdefault("TQDM_DISABLE", "1")

# 模型目录：环境变量 ASR_MODEL_DIR > 本机配置 ~/.agents/config/local.json（键 models.sensevoice-small）> 内置默认
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "tools", "lib"))
try:
    from tool_paths import tool_path, require_config
except Exception:  # 共享库暂不可用时回退到内置默认
    def tool_path(_dotted, fallback=None):
        return fallback

    def require_config(dotted):
        raise RuntimeError(f"共享配置内核不可用，无法解析 {dotted}；请确认仓库 tools/lib/tool_paths.py 存在")

MODEL_DIR = (
    os.environ.get("ASR_MODEL_DIR")
    or require_config("models.sensevoice-small")
)

def pick_device():
    # 设备是阈值类配置：配置键 runtime.asr-device（环境变量 ASR_DEVICE）；不设则自动探测 CUDA
    dev = tool_path("runtime.asr-device", None)
    if dev:
        return dev
    try:
        import torch
        if torch.cuda.is_available():
            return "cuda:0"
    except Exception:
        pass
    return "cpu"

def parse_args(argv):
    files, json_out = [], None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--json":
            if i + 1 < len(argv) and not argv[i + 1].startswith("--"):
                json_out = argv[i + 1]; i += 2; continue
            i += 1; continue
        files.append(a); i += 1
    return files, json_out

def container_hint(path):
    try:
        with open(path, "rb") as f:
            head = f.read(16)
    except Exception:
        return ""
    if head[:10] == b"#!SILK_V3" or b"\x02#!SILK" in head[:16]:
        return "silk(微信/QQ语音)"
    if head[:5] == b"#!AMR" or head[:5] == b"#!SILK":
        return "amr/silk"
    return ""

def main():
    if "--help" in sys.argv or "-h" in sys.argv:
        print(__doc__)
        return
    files, json_out = parse_args(sys.argv[1:])
    if not files:
        print("用法: python asr_transcribe.py <音频1> [音频2 ...] [--json <out.json>]")
        sys.exit(1)

    dev = pick_device()
    print("加载 SenseVoiceSmall on %s ..." % dev, flush=True)
    from funasr import AutoModel
    model = AutoModel(model=MODEL_DIR, trust_remote_code=True, disable_update=True, device=dev)

    results = []
    for f in files:
        name = os.path.basename(f)
        rec = {"file": name, "path": f}
        if not os.path.exists(f):
            rec.update({"status": "missing", "text": "", "emotion": []})
            print("== %s == [缺失]" % name, flush=True)
            results.append(rec); continue

        hint = container_hint(f)
        if hint:
            print("== %s == [提示: %s，无法直接读取时先转 wav]" % (name, hint), flush=True)
        print("== %s ==" % name, flush=True)
        try:
            res = model.generate(input=f, language="zh", use_itn=True, batch_size_s=60)
            raw = res[0]["text"] if res else ""
            emo = re.findall(r"<\|(HAPPY|SAD|ANGRY|NEUTRAL|FEARFUL|DISGUSTED|SURPRISED)\|>", raw)
            clean = re.sub(r"<\|[^|]+\|>", "", raw).strip()
            rec.update({"status": "ok", "text": clean, "emotion": emo})
        except Exception as e:
            rec.update({"status": "error", "error": str(e), "text": "", "emotion": []})
        results.append(rec)

    if json_out:
        with open(json_out, "w", encoding="utf-8") as fh:
            json.dump(results, fh, ensure_ascii=False, indent=2)
        print("[json] 已写入 %s" % json_out, flush=True)

    if not json_out:
        for rec in results:
            if rec["status"] == "ok":
                print("情绪标签:", rec["emotion"], flush=True)
                print("文本:", rec["text"], flush=True)
            elif rec["status"] == "missing":
                print("缺失: %s" % rec["file"], flush=True)

if __name__ == "__main__":
    main()
