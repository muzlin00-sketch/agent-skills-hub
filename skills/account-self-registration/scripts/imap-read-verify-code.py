#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 IMAP 收件箱读取验证码 / 验证链接（通用脚本，不内置任何账号或凭据）。

登录顺序按网易 163 / 126 / yeah 系邮箱的硬性要求实现：
    LOGIN -> 发送 RFC 2971 的 ID 命令 -> SELECT
顺序颠倒会被服务端拒绝（Unsafe Login / command SEARCH illegal in state AUTH）。

凭据优先从环境变量或 env 文件读取，避免进命令历史：
    IMAP_HOST / IMAP_PORT / IMAP_USER / IMAP_PASS / IMAP_MAILBOX

用法示例：
    # 只给主机和账号，密码放环境变量
    python imap-read-verify-code.py --host imap.example.com --user me@example.com --keyword 验证 --keyword code

    # 从项目 env 文件读（键名形如 SMTP_USER / SMTP_PASS 时会自动映射，主机名 smtp.* 会推导为 imap.*）
    python imap-read-verify-code.py --env-file /path/to/runtime.env --keyword Cloudflare

    # 机器可读输出
    python imap-read-verify-code.py --env-file /path/to/runtime.env --json

退出码：
    0  找到验证码或验证链接
    2  参数或凭据不全
    3  连上并搜到邮件，但没有验证码/验证链接
    4  IMAP 连接、登录或读取失败

安全约定：密码只用于 login()，不打印、不写文件、不进日志；输出里只出现邮件内容。
"""

import argparse
import email
import html
import imaplib
import json
import os
import re
import socket
import sys
import traceback
from datetime import datetime, timedelta, timezone
from email.header import decode_header, make_header
from email.utils import parsedate_to_datetime

DEFAULT_PORT = 993
DEFAULT_MAILBOX = "INBOX"

# 6 位数字验证码：前后不能再接数字（避免把手机号、订单号的一段当验证码）
CODE_RE = re.compile(r"(?<!\d)(\d{6})(?!\d)")
# 验证链接：先粗抓 URL，再按关键词筛
URL_RE = re.compile(r"https?://[^\s<>\"'）)】\]]+")
DEFAULT_LINK_HINTS = re.compile(
    r"(verify|verification|confirm|activate|activation|validation|validate|token|"
    r"code|signup|register|email|auth|invite|magic)",
    re.IGNORECASE,
)
DEFAULT_CODE_HINTS = (
    "验证",
    "验证码",
    "激活",
    "code",
    "verification",
    "verify",
    "otp",
    "confirm",
    "token",
)
ENV_ALIASES = {
    "host": ("IMAP_HOST", "SMTP_HOST"),
    "port": ("IMAP_PORT",),
    "user": ("IMAP_USER", "SMTP_USER"),
    "password": ("IMAP_PASS", "SMTP_PASS"),
    "mailbox": ("IMAP_MAILBOX",),
}


def setup_streams():
    """统一 UTF-8 输出，避免 Windows 终端按本地代码页解码出乱码。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass


def note(message):
    print(message, file=sys.stderr)


def parse_env_file(path):
    """读 KEY=VALUE 形式的 env 文件，忽略注释与空行，去掉成对引号与 export 前缀。"""
    values = {}
    try:
        with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                if line.lower().startswith("export "):
                    line = line[7:].strip()
                if "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip().rstrip("\r")
                if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                    value = value[1:-1]
                values[key] = value
    except OSError as exc:
        raise SystemExit(f"[错误] 读不到 env 文件 {path}：{exc}")
    return values


def resolve_option(cli_value, env, env_file_values, key):
    """取值优先级：命令行 > 环境变量 > env 文件。返回 (值, 来源说明)。"""
    if cli_value:
        return cli_value, "命令行"
    for name in ENV_ALIASES[key]:
        value = str(env.get(name) or "").strip()
        if value:
            return value, f"环境变量 {name}"
    if env_file_values:
        for name in ENV_ALIASES[key]:
            value = str(env_file_values.get(name) or "").strip()
            if value:
                return value, f"env 文件 {name}"
    return "", ""


def derive_imap_host(host, source):
    """当主机来自 SMTP_HOST 这类键时，把 smtp.x 推导成 imap.x，并明确提示这是推导值。"""
    if not host or not source.endswith("SMTP_HOST"):
        return host
    lowered = host.lower()
    if lowered.startswith("smtp."):
        derived = "imap." + host[len("smtp."):]
        note(f"[提示] 主机 {host} 来自 {source}，按 IMAP 惯例推导为 {derived}（不对就用 --host 明确指定）")
        return derived
    return host


def decode_header_text(raw, default=""):
    if not raw:
        return default
    try:
        return str(make_header(decode_header(raw)))
    except Exception:
        return str(raw)


def decode_part(part):
    payload = part.get_payload(decode=True)
    if payload is None:
        return ""
    charset = part.get_content_charset() or "utf-8"
    for encoding in (charset, "utf-8", "gb18030"):
        try:
            return payload.decode(encoding)
        except (LookupError, UnicodeDecodeError):
            continue
    return payload.decode("utf-8", errors="replace")


def html_to_text(markup):
    text = re.sub(r"(?is)<(script|style).*?</\1>", " ", markup)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def message_body(msg):
    """优先取 text/plain 正文，没有就退回 text/html 的纯文本化结果。"""
    plain, markup = [], []
    for part in msg.walk():
        if part.get_content_maintype() != "text":
            continue
        if part.get_filename():
            continue
        content_type = part.get_content_type()
        text = decode_part(part)
        if not text:
            continue
        if content_type == "text/plain":
            plain.append(text)
        elif content_type == "text/html":
            markup.append(html_to_text(text))
    if plain:
        return "\n".join(plain)
    return "\n".join(markup)


def collapse(text):
    return re.sub(r"\s+", " ", text or "").strip()


def keyword_hit(text, keywords):
    lowered = text.lower()
    return any(keyword.lower() in lowered for keyword in keywords)


def extract_codes(text, keywords):
    """抓 6 位数字，并按「附近是否有关键词/验证语境」打分排序。"""
    found = {}
    for match in CODE_RE.finditer(text):
        value = match.group(1)
        start, end = match.span()
        context = collapse(text[max(0, start - 60):end + 60])
        if keywords and keyword_hit(context, keywords):
            score = 3
        elif keyword_hit(context, DEFAULT_CODE_HINTS):
            score = 2
        else:
            score = 1
        # 纯年份、纯时间片段常见于页眉页脚，降权但不直接丢弃
        if value in ("2024", "2025", "2026", "2027"):
            score -= 1
        previous = found.get(value)
        if previous is None or score > previous["score"]:
            found[value] = {"value": value, "context": context, "score": score}
    return sorted(found.values(), key=lambda item: (-item["score"], item["value"]))


def extract_links(text, keywords):
    links, seen = [], set()
    for raw in URL_RE.findall(html.unescape(text or "")):
        url = raw.rstrip(".,;:!?。，；：！？\"'")
        if not url or url in seen:
            continue
        if DEFAULT_LINK_HINTS.search(url) or (keywords and keyword_hit(url, keywords)):
            seen.add(url)
            links.append(url)
    return links


def build_arg_parser():
    parser = argparse.ArgumentParser(
        description="从 IMAP 收件箱读取验证码 / 验证链接（登录后先发 ID 再 SELECT，兼容 163/126/yeah）。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--host", help="IMAP 主机，默认读 IMAP_HOST（也接受 SMTP_HOST 并推导 imap.*）")
    parser.add_argument("--port", type=int, help=f"IMAP SSL 端口，默认 {DEFAULT_PORT}")
    parser.add_argument("--user", help="邮箱账号，默认读 IMAP_USER（也接受 SMTP_USER）")
    parser.add_argument("--password", help="授权码；不推荐写在命令行（会进进程列表），优先用 IMAP_PASS 或 --env-file")
    parser.add_argument("--env-file", help="从 KEY=VALUE 文件读凭据（如项目配置的 runtime.env）")
    parser.add_argument("--mailbox", help=f"邮箱文件夹，默认 {DEFAULT_MAILBOX}")
    parser.add_argument(
        "--keyword",
        action="append",
        default=[],
        help="关键词，可重复；用于筛邮件与给验证码打分（如 --keyword 验证 --keyword Cloudflare）",
    )
    parser.add_argument("--max-messages", type=int, default=15, help="最多扫描最近多少封邮件，默认 15")
    parser.add_argument("--since-minutes", type=int, help="只看最近 N 分钟内的邮件（按 Date 头）")
    parser.add_argument("--timeout", type=int, default=20, help="连接与读超时秒数，默认 20")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--strict-keyword", action="store_true", help="关键词不命中时不回退扫最近邮件")
    parser.add_argument("--verbose", action="store_true", help="打印 ID 命令等排障信息（不含凭据）")
    return parser


def open_connection(host, port, timeout):
    socket.setdefaulttimeout(timeout)
    try:
        return imaplib.IMAP4_SSL(host, port, timeout=timeout)
    except TypeError:  # Python < 3.9 没有 timeout 参数
        return imaplib.IMAP4_SSL(host, port)


def send_client_id(conn, verbose=False):
    """RFC 2971：LOGIN 之后、SELECT 之前必须上报客户端标识，否则 163 系直接拒绝。"""
    imaplib.Commands["ID"] = ("NONAUTH", "AUTH", "SELECTED")
    try:
        conn._simple_command(
            "ID", '("name" "dsh" "version" "1.0" "vendor" "mozz")'
        )
        conn._untagged_response("OK", [None], "ID")
        if verbose:
            note("[信息] 已发送 IMAP ID 命令")
    except imaplib.IMAP4.error as exc:
        # 非网易系服务器可能不支持 ID 扩展，返回 BAD 不影响后续 SELECT
        note(f"[提示] 服务器不接受 IMAP ID 命令，已跳过：{exc}")


def fetch_messages(conn, mailbox, max_messages, since_minutes):
    typ, data = conn.select(mailbox, readonly=True)
    if typ != "OK":
        raise imaplib.IMAP4.error(f"SELECT {mailbox} 失败：{typ} {data}")
    typ, data = conn.search(None, "ALL")
    if typ != "OK":
        raise imaplib.IMAP4.error(f"SEARCH 失败：{typ} {data}")
    ids = (data[0] or b"").split()
    total = len(ids)
    if not total:
        return total, []

    cutoff = None
    if since_minutes:
        cutoff = datetime.now(timezone.utc) - timedelta(minutes=since_minutes)

    messages = []
    for num in list(reversed(ids))[: max_messages * 3]:
        if len(messages) >= max_messages:
            break
        typ, parts = conn.fetch(num, "(BODY.PEEK[])")
        if typ != "OK" or not parts:
            continue
        raw = None
        for part in parts:
            if isinstance(part, tuple) and len(part) == 2:
                raw = part[1]
                break
        if not raw:
            continue
        msg = email.message_from_bytes(raw)
        date_text = msg.get("Date", "")
        try:
            sent_at = parsedate_to_datetime(date_text)
            if sent_at.tzinfo is None:
                sent_at = sent_at.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            sent_at = None
        if cutoff is not None and sent_at is not None and sent_at < cutoff:
            continue
        body = message_body(msg)
        messages.append(
            {
                "seq": num.decode("ascii", "replace"),
                "date": sent_at.isoformat() if sent_at else date_text,
                "from": decode_header_text(msg.get("From", "")),
                "subject": decode_header_text(msg.get("Subject", "")),
                "body": body,
            }
        )
    return total, messages


def collect_matches(messages, keywords, strict_keyword):
    selected = messages
    if keywords:
        matched = [
            item
            for item in messages
            if keyword_hit(item["subject"] + "\n" + item["body"], keywords)
        ]
        if matched:
            selected = matched
        elif strict_keyword:
            return [], True
        else:
            note("[提示] 关键词没有命中任何邮件，已回退扫描最近邮件。")
    results = []
    for item in selected:
        codes = extract_codes(item["body"] + "\n" + item["subject"], keywords)
        links = extract_links(item["body"], keywords)
        if codes or links:
            results.append(
                {
                    "subject": item["subject"],
                    "from": item["from"],
                    "date": item["date"],
                    "codes": codes[:5],
                    "links": links[:5],
                }
            )
    return results, False


def print_human(results, total, mailbox):
    print(f"收件箱 {mailbox} 共 {total} 封，命中 {len(results)} 封。")
    for index, item in enumerate(results, 1):
        print(f"\n[{index}] {item['date']}  {item['from']}")
        print(f"    主题：{item['subject']}")
        for code in item["codes"]:
            print(f"    验证码：{code['value']}    （上下文：{code['context']}）")
        for link in item["links"]:
            print(f"    链接：{link}")


def main():
    setup_streams()
    args = build_arg_parser().parse_args()
    env_file_values = parse_env_file(args.env_file) if args.env_file else {}

    host, host_source = resolve_option(args.host, os.environ, env_file_values, "host")
    user, user_source = resolve_option(args.user, os.environ, env_file_values, "user")
    password, password_source = resolve_option(args.password, os.environ, env_file_values, "password")
    mailbox, mailbox_source = resolve_option(args.mailbox, os.environ, env_file_values, "mailbox")
    port_value, _ = resolve_option(str(args.port) if args.port else "", os.environ, env_file_values, "port")
    port = int(port_value) if port_value else DEFAULT_PORT
    mailbox = mailbox or DEFAULT_MAILBOX

    if not host or not user or not password:
        missing = [name for name, value in (("host", host), ("user", user), ("password", password)) if not value]
        note(
            "[错误] 缺少连接信息："
            + "、".join(missing)
            + "。用 --host/--user/--password、环境变量 IMAP_HOST/IMAP_USER/IMAP_PASS，或 --env-file 提供。"
        )
        return 2
    host = derive_imap_host(host, host_source)
    if args.verbose:
        note(f"[信息] 目标 {host}:{port}  账号 {user}  文件夹 {mailbox}")
        note(f"[信息] 凭据来源：{password_source}（值不显示）")

    conn = None
    try:
        conn = open_connection(host, port, args.timeout)
        typ, data = conn.login(user, password)
        if typ != "OK":
            raise imaplib.IMAP4.error(f"LOGIN 失败：{typ} {data}")
        send_client_id(conn, verbose=args.verbose)
        total, messages = fetch_messages(conn, mailbox, args.max_messages, args.since_minutes)
        results, strict_miss = collect_matches(messages, args.keyword, args.strict_keyword)

        if args.json:
            print(
                json.dumps(
                    {
                        "ok": bool(results),
                        "mailbox": mailbox,
                        "total": total,
                        "strict_keyword_miss": strict_miss,
                        "matches": results,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
        elif results:
            print_human(results, total, mailbox)
        elif strict_miss:
            note("[结果] 关键词未命中任何邮件（--strict-keyword 已开启）。")
        else:
            note("[结果] 连上并读到邮件，但没有发现验证码或验证链接。可加 --max-messages / --since-minutes 放宽。")

        return 0 if results else 3
    except (imaplib.IMAP4.error, OSError, socket.timeout) as exc:
        note(f"[错误] IMAP 操作失败：{exc}")
        if args.verbose:
            traceback.print_exc()
        return 4
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            try:
                conn.logout()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
