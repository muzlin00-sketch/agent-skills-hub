# -*- coding: utf-8 -*-
"""音频情绪/语境分析：基频(音高)、起伏、响度动态、语速。
用法: python audio_analyze.py <音频.wav> [--text 台词] [--json]
输出量化指标 + 语境倾向解读（低沉/平淡/幽怨/冷嘲/决意/惊讶）。
"""
import argparse, json, sys
import numpy as np
import librosa


def analyze(path, text=None):
    y, sr = librosa.load(path, sr=22050, mono=True)
    dur = len(y) / sr

    # 响度（RMS 分贝）
    rms = librosa.feature.rms(y=y)[0]
    eps = 1e-8
    rms_db = 20 * np.log10(np.maximum(rms, eps))
    rms_db = rms_db[rms_db > -70]
    # 排除静音/呼吸帧，只看活跃发声段
    if len(rms_db):
        active = rms_db[rms_db > (np.max(rms_db) - 35)]
    else:
        active = rms_db
    rms_db = active if len(active) > 5 else rms_db
    rms_mean = float(np.mean(rms_db)) if len(rms_db) else -60.0
    rms_std = float(np.std(rms_db)) if len(rms_db) else 0.0
    if len(rms_db) >= 10:
        dyn = float(np.percentile(rms_db, 95) - np.percentile(rms_db, 5))
    else:
        dyn = 0.0

    # 基频（pyin）
    try:
        f0, voiced, _ = librosa.pyin(y, fmin=60, fmax=420, sr=sr)
        f0v = f0[~np.isnan(f0)]
        if len(f0v) > 5:
            f0_med = float(np.median(f0v))
            f0_mean = float(np.mean(f0v))
            f0_std = float(np.std(f0v))
            voiced_ratio = float(np.mean(~np.isnan(f0)))
            st_range = float(12 * np.log2(np.max(f0v) / np.min(f0v)))
        else:
            f0_med = f0_mean = f0_std = st_range = 0.0
            voiced_ratio = 0.0
    except Exception:
        f0_med = f0_mean = f0_std = st_range = voiced_ratio = 0.0

    chars_per_sec = None
    if text:
        chars_per_sec = len(text.replace(" ", "")) / dur

    def pitch_label(v):
        if v <= 0: return "无基频"
        if v < 175: return "低沉"
        if v < 215: return "适中"
        return "偏高"

    def std_label(v):
        if v <= 0: return "—"
        if v < 28: return "很平"
        if v < 48: return "平缓"
        return "起伏明显"

    def dyn_label(v):
        if v < 4: return "平淡"
        if v < 7: return "正常"
        return "情绪起伏大"

    def rate_label(v):
        if v is None: return "—"
        if v < 3: return "缓慢"
        if v < 4.5: return "正常"
        return "偏快"

    return {
        "duration_s": round(dur, 2),
        "f0_median_hz": round(f0_med, 1),
        "f0_mean_hz": round(f0_mean, 1),
        "f0_std_hz": round(f0_std, 1),
        "f0_range_st": round(st_range, 1),
        "voiced_ratio": round(voiced_ratio, 2),
        "rms_db_mean": round(rms_mean, 1),
        "rms_db_std": round(rms_std, 1),
        "dyn_range_db": round(dyn, 1),
        "chars_per_sec": round(chars_per_sec, 2) if chars_per_sec else None,
        "interpret": {
            "音高": pitch_label(f0_med),
            "起伏": std_label(f0_std),
            "动态": dyn_label(dyn),
            "语速": rate_label(chars_per_sec),
        },
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("file")
    ap.add_argument("--text", default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    r = analyze(args.file, args.text)
    if args.json:
        print(json.dumps(r, ensure_ascii=False, indent=1))
        return
    print("== %s ==" % args.file)
    print("时长 %.2fs | 音高 中位 %.1fHz 均 %.1fHz | 起伏 σ%.1fHz(%s) | 跨度 %.1f半音" % (
        r["duration_s"], r["f0_median_hz"], r["f0_mean_hz"], r["f0_std_hz"], r["interpret"]["起伏"], r["f0_range_st"]))
    print("响度 均值 %.1fdB 波动 %.1f 动态 %.1fdB(%s) | 有声占比 %.0f%%" % (
        r["rms_db_mean"], r["rms_db_std"], r["dyn_range_db"], r["interpret"]["动态"], r["voiced_ratio"] * 100))
    if r["chars_per_sec"]:
        print("语速 %.2f 字/秒(%s)" % (r["chars_per_sec"], r["interpret"]["语速"]))


if __name__ == "__main__":
    main()
