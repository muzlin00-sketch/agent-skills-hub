# -*- coding: utf-8 -*-
"""构建 25-30s TTS 参考音色：拼接同角色干净对白（.lab 字幕），输出 48kHz/16bit/单声道 WAV。
用法: python build_refs.py <config.json>
config: { "out_dir": "...", "voices": { "out.wav": { "dir": "...", "target_sec": 30,
          "min_clip_sec": 1.5, "max_clip_sec": 11, "dialog_prefix": "vo_dialog_",
          "files": ["vo_dialog_xxx.wav", ...] } }
  "files" 指定后按给定顺序拼接这些台词（情绪语境可控），忽略自动挑选；省略则自动按时长挑选。
"""
import json, struct, sys, wave
from pathlib import Path

SKIP_MARK = ("#", "{", "（", "(")


def load_wav(path):
    with wave.open(str(path), "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        sw = w.getsampwidth()
        frames = w.readframes(w.getnframes())
    fmt = "<h" if sw == 2 else "<i" if sw == 4 else None
    if not fmt:
        raise ValueError("unsupported sample width %d" % sw)
    samples = struct.unpack("<%d%s" % (len(frames) // sw, fmt[1]), frames)
    if ch == 2:
        samples = samples[0::2]
    return sr, list(samples)


def save_wav(path, sr, samples):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(struct.pack("<%dh" % len(samples), *samples))


def silence(sr, sec):
    return [0] * int(sr * sec)


def build_one(cfg, out_path):
    root = Path(cfg["dir"])
    prefix = cfg.get("dialog_prefix", "vo_dialog_")
    target = float(cfg.get("target_sec", 25))
    min_dur = float(cfg.get("min_clip_sec", 1.5))
    max_dur = float(cfg.get("max_clip_sec", 11))

    clips = []
    if cfg.get("files"):
        for rel in cfg["files"]:
            w = root / rel
            if not w.exists():
                print("missing file:", w)
                continue
            lab = w.with_suffix(".lab")
            text = lab.read_text(encoding="utf-8", errors="replace").strip() if lab.exists() else ""
            try:
                sr, samples = load_wav(w)
            except Exception:
                continue
            dur = len(samples) / sr
            clips.append((dur, w.name, text, sr, samples))
    else:
        for w in sorted(root.rglob(prefix + "*.wav")):
            lab = w.with_suffix(".lab")
            text = lab.read_text(encoding="utf-8", errors="replace").strip() if lab.exists() else ""
            if not text or any(m in text for m in SKIP_MARK):
                continue
            try:
                sr, samples = load_wav(w)
            except Exception:
                continue
            dur = len(samples) / sr
            if min_dur <= dur <= max_dur:
                clips.append((dur, w.name, text, sr, samples))
    print("eligible=%d" % len(clips))
    if not clips:
        print("no clips, skip")
        return

    if not cfg.get("files"):
        clips.sort(reverse=True, key=lambda x: x[0])
    parts, total, picked = [], 0.0, []
    for dur, fn, text, c_sr, samples in clips:
        if total + dur > target + 1.0:
            continue
        parts.append(samples)
        parts.append(silence(c_sr, 0.3))
        total += dur + 0.3
        picked.append((fn, dur, text))
        if total >= target - 0.5:
            break

    if parts and len(parts[-1]) < int(0.3 * clips[0][3]):
        parts.pop()
    combined = []
    for p in parts:
        combined.extend(p)
    sr = clips[0][3]
    save_wav(out_path, sr, combined)
    print("%s: %.1fs, %d clips" % (out_path.name, len(combined) / sr, len(picked)))
    for fn, dur, text in picked:
        print("    %.1fs %s  %s" % (dur, fn, text[:28]))


def main():
    if "--help" in sys.argv or "-h" in sys.argv:
        print(__doc__)
        return
    if len(sys.argv) < 2:
        print("用法: python build_refs.py <config.json>")
        sys.exit(1)
    cfg = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    out_dir = Path(cfg["out_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    for name, voice_cfg in cfg["voices"].items():
        print("== %s ==" % name)
        build_one(voice_cfg, out_dir / name)


if __name__ == "__main__":
    main()
