"""BiRefNet-matting 快速抠像：图片/视频 -> RGBA PNG（可选合成绿幕/暗底 mp4）。

用法示例：
  python matte_media.py -i in.png -o out.png
  python matte_media.py -i in.mp4 -o frames_dir --bg green --size 432x768
"""
import argparse, os, sys, time
import numpy as np
import cv2

# 模型目录：环境变量 BIREFNET_MODEL_DIR > 本机配置 ~/.agents/config/local.json（键 models.birefnet-matting）> 内置默认
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "tools", "lib"))
try:
    from tool_paths import tool_path, require_config
except Exception:  # 共享库暂不可用时回退到内置默认
    def tool_path(_dotted, fallback=None):
        return fallback

    def require_config(dotted):
        raise RuntimeError(f"共享配置内核不可用，无法解析 {dotted}；请确认仓库 tools/lib/tool_paths.py 存在")

MODEL_DIR = (
    os.environ.get("BIREFNET_MODEL_DIR")
    or require_config("models.birefnet-matting")
)
SIZE = 1024
GREEN = np.array([64, 177, 0], dtype=np.float32)


def load_model(device):
    import torch
    from transformers import AutoModelForImageSegmentation
    from torchvision import transforms
    model = AutoModelForImageSegmentation.from_pretrained(MODEL_DIR, trust_remote_code=True).to(device).eval()
    norm = transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])
    return model, norm, torch


def prep(bgr, norm, torch):
    h, w = bgr.shape[:2]
    scale = SIZE / max(h, w)
    nh, nw = int(round(h * scale)), int(round(w * scale))
    rgb = cv2.cvtColor(cv2.resize(bgr, (nw, nh), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
    canvas = np.full((SIZE, SIZE, 3), 255, np.uint8)
    x0 = (SIZE - nw) // 2
    y0 = (SIZE - nh) // 2
    canvas[y0:y0 + nh, x0:x0 + nw] = rgb
    t = torch.from_numpy(canvas.transpose(2, 0, 1)).float().div_(255)
    return norm(t), (h, w, x0, y0, nw, nh)


def infer_batch(model, torch, tensors, device):
    batch = torch.stack(tensors).to(device)
    with torch.no_grad(), torch.autocast("cuda", dtype=torch.float16):
        out = model(batch)
    logits = out[0] if isinstance(out, (tuple, list)) else out.logits
    if isinstance(logits, (tuple, list)):
        logits = logits[0]
    return torch.sigmoid(logits[:, 0]).float().cpu().numpy()


def postprocess(pred, meta, bgr, erode=True):
    h, w, x0, y0, nw, nh = meta
    a = (pred[y0:y0 + nh, x0:x0 + nw] * 255).astype(np.uint8)
    a = cv2.resize(a, (w, h), interpolation=cv2.INTER_LINEAR)
    if erode:
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        a = cv2.erode(a, k, iterations=1)
        a = cv2.GaussianBlur(a, (5, 5), 0)
    rgba = np.dstack([bgr, a])
    return rgba, a


def decontaminate(bgr, a):
    bg = np.float32(255.0)
    a_f = (a.astype(np.float32) / 255.0)[..., None]
    fg = (bgr.astype(np.float32) - bg * (1.0 - a_f)) / np.maximum(a_f, 1e-4)
    return np.clip(fg, 0, 255).astype(np.float32)


def encode_mp4(frames, out_path, fps, size):
    import av
    W, H = size
    container = av.open(out_path, mode="w")
    stream = container.add_stream("libx264", rate=fps)
    stream.width = W
    stream.height = H
    stream.pix_fmt = "yuv420p"
    stream.options = {"crf": "26", "preset": "veryfast", "movflags": "+faststart"}
    for bgr in frames:
        small = cv2.resize(bgr, (W, H), interpolation=cv2.INTER_AREA)
        for packet in stream.encode(av.VideoFrame.from_ndarray(small, format="bgr24")):
            container.mux(packet)
    for packet in stream.encode():
        container.mux(packet)
    container.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-i", "--input", required=True)
    ap.add_argument("-o", "--output", required=True)
    ap.add_argument("--bg", choices=["green", "dark"], default=None)
    ap.add_argument("--size", default="432x768")
    ap.add_argument("--fps", type=int, default=24)
    ap.add_argument("--batch", type=int, default=4)
    ap.add_argument("--device", default="cuda")
    args = ap.parse_args()

    device = args.device if args.device == "cpu" or not __import__("torch").cuda.is_available() else "cuda"
    model, norm, torch = load_model(device)
    W, H = (int(x) for x in args.size.split("x"))
    t0 = time.time()

    img = cv2.imread(args.input, cv2.IMREAD_COLOR)
    if img is not None:
        t, meta = prep(img, norm, torch)
        preds = infer_batch(model, torch, [t], device)
        rgba, _ = postprocess(preds[0], meta, img)
        cv2.imwrite(args.output, rgba)
        print(f"OK image -> {args.output} ({time.time()-t0:.1f}s)", flush=True)
        return

    cap = cv2.VideoCapture(args.input)
    if not cap.isOpened():
        sys.exit("cannot open input: " + args.input)
    fps = args.fps or cap.get(cv2.CAP_PROP_FPS)
    os.makedirs(args.output, exist_ok=True)
    frames = []
    buf_t, buf_m, buf_b = [], [], []
    idx = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        t, m = prep(frame, norm, torch)
        buf_t.append(t)
        buf_m.append(m)
        buf_b.append(frame)
        idx += 1  # Count the buffered frame before full-batch or tail numbering.
        if len(buf_t) >= args.batch:
            preds = infer_batch(model, torch, buf_t, device)
            for j, pred in enumerate(preds):
                rgba, _ = postprocess(pred, buf_m[j], buf_b[j])
                cv2.imwrite(os.path.join(args.output, f"m{idx - len(buf_t) + j:04d}.png"), rgba)
                if args.bg:
                    frames.append(compose_bg(buf_b[j], _, GREEN if args.bg == "green" else None))
            buf_t, buf_m, buf_b = [], [], []
        if idx % 24 == 0:
            print(f"  {idx} frames  {time.time()-t0:.0f}s", flush=True)
    if buf_t:
        preds = infer_batch(model, torch, buf_t, device)
        for j, pred in enumerate(preds):
            rgba, a = postprocess(pred, buf_m[j], buf_b[j])
            cv2.imwrite(os.path.join(args.output, f"m{idx - len(buf_t) + j:04d}.png"), rgba)
            if args.bg:
                frames.append(compose_bg(buf_b[j], a, GREEN if args.bg == "green" else None))
    cap.release()
    print(f"OK frames -> {args.output} ({idx} frames, {time.time()-t0:.1f}s)", flush=True)
    if args.bg and frames:
        out = os.path.join(args.output, f"composite_{args.bg}.mp4")
        encode_mp4(frames, out, fps, (W, H))
        print("OK composite ->", out, flush=True)


def compose_bg(bgr, a, green):
    bgr_f = bgr.astype(np.float32)
    fg = decontaminate(bgr_f, a)
    a_f = (a.astype(np.float32) / 255.0)[..., None]
    if green is not None:
        bg = GREEN
    else:
        Hh, Ww = bgr.shape[:2]
        yy, xx = np.mgrid[0:Hh, 0:Ww]
        bg = np.zeros((Hh, Ww, 3), dtype=np.float32)
        bg[..., 0] = 30
        bg[..., 1] = 34
        bg[..., 2] = 36
        glow = np.exp(-(((xx - Ww / 2) / (Ww * 0.42)) ** 2 + ((yy - Hh * 0.35) / (Hh * 0.34)) ** 2))
        bg += np.stack([glow * 8, glow * 10, glow * 12], axis=-1)
    return np.clip(fg * a_f + bg * (1.0 - a_f), 0, 255).astype(np.uint8)


if __name__ == "__main__":
    main()
