# -*- coding: utf-8 -*-
"""Gemini 官方通道 API 密钥：统一从配置注册表取。

口径全部来自 config/registry.json 的 `secrets.gemini.api-key`：
- 规范环境变量 `GEMINI_API_KEY`，旧名 `GOOGLE_API_KEY` 已登记为环境变量别名；
- 密钥只允许来自环境变量或 runtime 配置文件，**不写进本机配置、不写进技能正文或仓库**。

两个技能目录（ui-design 与 ui-build/visual）各有一份同名副本，内容必须完全一致：
改一处必须同步另一处，`md5` 一致是硬要求（它们是同一份文件的重复副本，不是两套实现）。
"""
import os
import sys

_REPO = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
sys.path.insert(0, os.path.join(_REPO, "tools", "lib"))

try:
    from tool_paths import get_config
except Exception:  # 共享配置内核不可用时不静默降级成"没有密钥"，而是给出明确原因
    get_config = None

KEY = "secrets.gemini.api-key"
ENVS = ("GEMINI_API_KEY", "GOOGLE_API_KEY")


def gemini_key():
    """返回密钥；没配则返回 None（调用方负责报可执行的引导，而不是 print 一个假占位符）。"""
    if get_config is not None:
        value = get_config(KEY)
        if value:
            return str(value).strip()
        return None
    # 内核不可用时的兜底：只认注册表那两个环境变量名，顺序与注册表一致
    for env in ENVS:
        value = os.environ.get(env)
        if value:
            return value.strip()
    return None


def missing_key_hint():
    """统一的可执行提示：密钥该放哪、两种写法分别长什么样。"""
    return (
        "未找到 Gemini 密钥：配置键 secrets.gemini.api-key（环境变量 GEMINI_API_KEY，旧名 GOOGLE_API_KEY 仍认）。\n"
        "  1) 环境变量：export GEMINI_API_KEY=<你的密钥>（写进 ~/.zshrc 或 runtime env 文件长期生效）\n"
        "  2) 密钥只放环境变量或 runtime 配置文件，不要写进 ~/.agents/config/local.json、技能正文或仓库\n"
        "  3) 申请入口：https://aistudio.google.com/apikey\n"
        "  查看当前解析结果：node tools/lib/config.mjs get secrets.gemini.api-key --json"
    )
