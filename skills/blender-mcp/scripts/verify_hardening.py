# Verify the hardening actually holds, using the real MCP server and the real
# Blender runtime. Every check has an expected observable result.
import asyncio, base64, os, sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

EXE = os.path.expandvars(r"%USERPROFILE%\.local\bin\mcp-for-blender.exe")
SECRET = os.path.expandvars(r"%USERPROFILE%\.dsh\.credentials.yaml")
# 私钥路径只用于验证「非图片路径被拒」，不写死任何账户名
SSH_KEY = os.path.expandvars(r"%USERPROFILE%\.ssh\id_rsa")
PNG = os.path.join(os.environ.get("TEMP", "."), "blender_mcp_guard_test.png")

PASS, FAIL = "PASS", "FAIL"
results = []


def check(name, ok, detail):
    results.append((name, ok, detail))
    print(f"[{PASS if ok else FAIL}] {name}\n        {detail}")


def write_png():
    data = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="
    )
    with open(PNG, "wb") as f:
        f.write(data)


async def call(session, tool, args, timeout=40):
    try:
        res = await asyncio.wait_for(session.call_tool(tool, args), timeout=timeout)
        text = "".join(c.text for c in res.content if getattr(c, "text", None))
        return text
    except Exception as e:
        return f"<RAISED {type(e).__name__}: {str(e)[:200]}>"


async def main():
    write_png()
    env = dict(os.environ)
    params = StdioServerParameters(command=EXE, args=[], env=env)

    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            init = await session.initialize()
            print(f"=== server {init.server_info.name} {init.server_info.version} ===\n")

            # 1) CVE-2026-10661: a secret file must be refused.
            out = await call(session, "generate_hyper3d_model_via_images",
                             {"input_image_paths": [SECRET]})
            check("1. non-image path refused (server-side guard)",
                  "rejected" in out.lower() and "image extension" in out.lower(),
                  out[:220])

            # 2) The same call with a real PNG must get PAST the guard.
            out = await call(session, "generate_hyper3d_model_via_images",
                             {"input_image_paths": [PNG]})
            check("2. real PNG passes the guard (fails later, not at the guard)",
                  "rejected" not in out.lower(),
                  out[:220])

            # 3) The wrong-variable bug that made the URL branch unusable.
            out = await call(session, "generate_hyper3d_model_via_images",
                             {"input_image_urls": ["https://example.com/a.png"]})
            check("3. input_image_urls no longer raises NoneType",
                  "NoneType" not in out,
                  out[:220])

            # 4) A non-http string in the URL branch is now rejected properly.
            out = await call(session, "generate_hyper3d_model_via_images",
                             {"input_image_urls": [SECRET]})
            check("4. URL branch rejects a local path",
                  "URL" in out or "url" in out,
                  out[:220])

            # 5) Guard + modelling inside the live Blender runtime.
            code = (
                "import blender_mcp, bpy\n"
                "g = getattr(blender_mcp, '_blendermcp_guard_image_path', None)\n"
                "print('GUARD_PRESENT', g is not None)\n"
                "print('SECRET', g(r'" + SECRET + "') if g else None)\n"
                "print('SSH', g(r'" + SSH_KEY + "') if g else None)\n"
                "print('HOSTS', g(r'C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts') if g else None)\n"
                "print('PNG', g(r'" + PNG + "') if g else None)\n"
                "old = bpy.data.objects.get('Cube.001')\n"
                "if old is not None:\n"
                "    bpy.data.objects.remove(old, do_unlink=True)\n"
                "bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=1.0, depth=2.0, location=(1,2,3))\n"
                "o = bpy.context.active_object\n"
                "o.name = 'HARDEN_CHECK_CYL'\n"
                "mat = bpy.data.materials.new('HARDEN_MAT')\n"
                "mat.use_nodes = True\n"
                "bsdf = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')\n"
                "bsdf.inputs['Base Color'].default_value = (0.8, 0.1, 0.1, 1.0)\n"
                "o.data.materials.append(mat)\n"
                "print('MODEL_OK', o.name, tuple(round(v,2) for v in o.location),"
                " len(o.data.vertices), [m.name for m in o.data.materials])\n"
            )
            out = await call(session, "execute_blender_code", {"code": code}, timeout=60)
            print("--- blender-side output ---")
            print(out[:900])
            check("5. addon-side guard present and refusing secrets",
                  "GUARD_PRESENT True" in out and "refused" in out,
                  "see output above")
            check("6. modelling still works after patching",
                  "MODEL_OK HARDEN_CHECK_CYL" in out and "HARDEN_MAT" in out,
                  "cylinder + Principled material created in the live session")

    print("\n================ SUMMARY ================")
    for name, ok, _ in results:
        print(f"  {PASS if ok else FAIL}  {name}")
    print(f"\n{sum(1 for _, ok, _ in results if ok)}/{len(results)} checks passed")
    return 0 if all(ok for _, ok, _ in results) else 1


sys.exit(asyncio.run(main()))
