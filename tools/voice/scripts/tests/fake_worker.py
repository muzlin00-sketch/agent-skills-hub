# -*- coding: utf-8 -*-
"""假 worker：不加载任何模型，只复刻真 worker 的"单例行为"，用于在**不碰 GPU** 的前提下
回归测试客户端的并发防护（见 tests/singleton-guard.test.mjs）。

复刻的关键行为（与 direct_tts_worker.py 一致）：
- 先独占 127.0.0.1:<TTS_SINGLETON_PORT>，绑不上就退出（exit 9）——单例的硬保证；
- 加载前写 loading.json（含 pid/phase/心跳），加载中每 0.5s 刷新；
- 加载结束后写 ready.json、phase=ready；
- 退出时只删属于自己 pid 的标记；
- 每次启动都往 spawns.log 追加一行 —— 测试用它统计"到底启动了几个 worker"。
"""
import json
import os
import socket
import sys
import threading
import time

BASE = os.environ.get("TTS_DIRECT_DIR") or os.path.join(os.path.expanduser("~"), ".codex", "tmp", "tts_direct")
QUEUE_DIR = os.environ.get("TTS_QUEUE_DIR") or os.path.join(BASE, "queue")
READY_FILE = os.environ.get("TTS_READY_FILE") or os.path.join(BASE, "ready.json")
LOADING_FILE = os.environ.get("TTS_LOADING_FILE") or os.path.join(BASE, "loading.json")
PORT = int(os.environ.get("TTS_SINGLETON_PORT", "8731"))
LOAD_SECONDS = float(os.environ.get("FAKE_LOAD_SECONDS", "1"))
RUN_SECONDS = float(os.environ.get("FAKE_RUN_SECONDS", "120"))
STARTED_AT = time.time()

os.makedirs(QUEUE_DIR, exist_ok=True)
# 「尝试启动」计数：**在抢端口之前**记一笔。测试用它断言"客户端到底 spawn 了几个进程"，
# 而不只是"几个成功抢到端口"（后者会掩盖客户端互斥失效的问题）。
with open(os.path.join(BASE, "attempts.log"), "a", encoding="utf-8") as f:
    f.write(f"{os.getpid()} {time.time()}\n")


def log(msg):
    try:
        with open(os.path.join(BASE, "worker.log"), "a", encoding="utf-8") as f:
            f.write(f"[fake {time.strftime('%H:%M:%S')}] {msg}\n")
    except OSError:
        pass


# 1) 单例端口：绑不上 = 已有 worker → 立刻退出（这正是防止重复加载的关键）
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
try:
    s.bind(("127.0.0.1", PORT))
    s.listen(16)
except OSError as e:
    log(f"单例端口 {PORT} 被占用，退出：{e}")
    sys.exit(9)


def _acceptor():
    while True:
        try:
            c, _ = s.accept()
            c.close()
        except OSError:
            return


threading.Thread(target=_acceptor, daemon=True).start()

# 2) 记录一次"真实启动"，供测试计数
with open(os.path.join(BASE, "spawns.log"), "a", encoding="utf-8") as f:
    f.write(f"{os.getpid()} {time.time()}\n")
log(f"假 worker 启动 pid={os.getpid()} port={PORT} 加载 {LOAD_SECONDS}s")

_stop = threading.Event()


def _heartbeat():
    while not _stop.is_set():
        try:
            with open(LOADING_FILE, "w", encoding="utf-8") as f:
                json.dump({"pid": os.getpid(), "phase": "loading", "started_at": STARTED_AT, "updated_at": time.time()}, f)
        except OSError:
            pass
        _stop.wait(0.5)


hb = threading.Thread(target=_heartbeat, daemon=True)
hb.start()

# 3) 模拟模型加载
deadline = time.time() + LOAD_SECONDS
while time.time() < deadline:
    if os.path.exists(os.path.join(QUEUE_DIR, "stop")):
        break
    time.sleep(0.2)

_stop.set()
with open(LOADING_FILE, "w", encoding="utf-8") as f:
    json.dump({"pid": os.getpid(), "phase": "ready", "started_at": STARTED_AT, "updated_at": time.time()}, f)
with open(READY_FILE, "w", encoding="utf-8") as f:
    json.dump({"pid": os.getpid(), "ready_at": time.time(), "queue_dir": QUEUE_DIR}, f)
log("假 worker 就绪")

# 4) 空转，直到 stop 标记 / 超时
end = time.time() + RUN_SECONDS
while time.time() < end:
    if os.path.exists(os.path.join(QUEUE_DIR, "stop")):
        try:
            os.remove(os.path.join(QUEUE_DIR, "stop"))
        except OSError:
            pass
        break
    time.sleep(0.2)

# 5) 只清理属于自己 pid 的标记
for p in (READY_FILE, LOADING_FILE):
    try:
        with open(p, "r", encoding="utf-8") as f:
            if int(json.load(f).get("pid", -1)) != os.getpid():
                continue
    except Exception:
        continue
    try:
        os.remove(p)
    except OSError:
        pass
log("假 worker 退出（端口已释放）")
