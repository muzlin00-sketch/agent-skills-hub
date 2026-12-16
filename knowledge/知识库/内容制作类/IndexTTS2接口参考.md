# IndexTTS2 API 参考

## /tts 18 个位置参数（固定顺序，不可乱序）

1. `prompt_audio`：音色参考音频（≤30s，推荐 25-30s）
2. `text`：待合成文本（向量模式注入 `[VEC:...]`）
3. `emo_control`：情感模式，四选一：
   - `与音色参考音频相同`（音色优先，推荐基线）
   - `使用情感参考音频`
   - `使用情感向量控制`
   - `使用情感描述文本控制`
4. `emo_audio`：情感参考音频（文件或 null）
5. `emo_text`：情感描述文本
6. `emo_random`：随机情感（false/true）
7-14. `emo_vec_1..emo_vec_8`：8 维情感向量，顺序为 喜、怒、哀、惧、厌恶、低落、惊喜、平静；单维 0-1.4
15. `top_k=30`
16. `top_p=0.8`
17. `temperature=0.8`
18. `max_text_tokens_per_segment=120`

## 情感向量注入规则

- 向量模式必须双保险：`emo_control="使用情感向量控制"` + 文本注入 `[VEC:v1,v2,...,v8] 原始文本`
- `sum(vec) <= 1.5` 优先保证音色相似；从低强度起步（0.25-0.4/维）
- 音色基线：模式"与音色参考音频相同" + 8 维全 0 + 不注入

## Python 最小模板（gradio_client）

```python
from gradio_client import Client, handle_file

client = Client("http://127.0.0.1:7860/", httpx_kwargs={"trust_env": False})
result = client.predict(
    handle_file(r"<参考音目录>/参考音色.wav"),  # 实际路径查配置键 paths.tts-refs
    "[VEC:0,0,0,0,0,0,0,0] 你好，我在这里。",
    "与音色参考音频相同",
    None, "", False,
    0, 0, 0, 0, 0, 0, 0, 0,
    30, 0.8, 0.8, 120,
    api_name="/tts",
)
```

注意：本机系统代理开启时，Python httpx 默认会把 localhost 请求发给代理（502）。
解决：进程环境设 `NO_PROXY=localhost,127.0.0.1,::1`，或 `httpx_kwargs={"trust_env": False}`。

## 性能指标（服务端日志）

- 评估看 `gpt_gen_time` / `s2mel_time` / `bigvgan_time` / `Total inference time` / `RTF`
- 4070 Ti + fp16 实测：短句稳态 RTF≈2.0（约 7.5s/句）；25-30s 参考单条 10-15s 完成
- 首条生成含预热约 40s 属正常

## 已知崩溃与修复

- dtype 不匹配 `float != c10::Half`：`semantic_codec.quantize()` 输出 `S_ref` 需 `.to(dtype=self.dtype)`（fp16/bf16 边界转换，勿整体 .half()）
- 生成后 GPU 100% 持续十几分钟：孤儿任务（客户端被杀），杀 python/node 并重启服务
- `GET /gradio_api/call/tts/{id}` 返回 `404: Not Found`：事件未绑定 session，改用 @gradio/client 的 submit 链路或 gradio_client predict，勿手搓 /call 协议
