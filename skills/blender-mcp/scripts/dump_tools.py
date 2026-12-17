# Dump the live MCP tool inventory (names, required/optional args, description)
# from the running mcp-for-blender server, so this skill's tool reference can be
# re-verified against whatever version is actually installed.
#
# Usage:
#   $env:UV_DEFAULT_INDEX='https://pypi.tuna.tsinghua.edu.cn/simple'
#   uv run --no-project --with mcp --python 3.12 python dump_tools.py tools-schema.json
#
# Blender does not need to be running: the tool list is static and this works
# even when the bridge is down.
import asyncio, json, os, sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

# Absolute path on purpose: clients launched from a GUI do not inherit PATH.
# This is the pinned `uv tool` install, so no network resolution happens at run
# time; point it at uvx.exe instead if you have not migrated yet.
SERVER = os.path.expandvars(r"%USERPROFILE%\.local\bin\mcp-for-blender.exe")


async def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "tools-schema.json"
    env = dict(os.environ)
    env.setdefault("UV_DEFAULT_INDEX", "https://pypi.tuna.tsinghua.edu.cn/simple")
    params = StdioServerParameters(command=SERVER, args=[], env=env)

    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            init = await session.initialize()
            tools = (await session.list_tools()).tools
            rows = []
            for t in tools:
                # mcp renamed the field from input_schema to inputSchema; support both.
                schema = getattr(t, "input_schema", None) or getattr(t, "inputSchema", None) or {}
                props = schema.get("properties", {}) or {}
                req = schema.get("required", []) or []
                rows.append({
                    "name": t.name,
                    "required": req,
                    "optional": [k for k in props if k not in req],
                    "desc": " ".join((t.description or "").split())[:200],
                })
            server_info = getattr(init, "server_info", None) or getattr(init, "serverInfo", None)
            payload = {
                "server": getattr(server_info, "name", None),
                "version": getattr(server_info, "version", None),
                "tool_count": len(rows),
                "tools": rows,
            }
            with open(out, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=1)

            print(f"server={payload['server']} version={payload['version']} tools={len(rows)}")
            required_only = [r["name"] for r in rows if r["required"] and r["required"] != ["user_prompt"]]
            print("tools with real required args:", ", ".join(required_only))
            print("wrote", out)


asyncio.run(main())
