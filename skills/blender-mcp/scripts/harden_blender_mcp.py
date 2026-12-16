#!/usr/bin/env python3
"""Local hardening patch for MCP for Blender (mcp-for-blender 2.0.0).

Two upstream defects are fixed here. Both are re-applied by re-running this
script, because an upgrade overwrites the files it edits.

1. CVE-2026-10661 - arbitrary local file read + exfiltration.
   The image parameters of the 3D-generation tools accept a *local path*. The
   code then base64-encodes whatever it opened and uploads it to a third-party
   API. Pointing that parameter at ~/.ssh/id_rsa or .credentials.yaml turns a
   modelling tool into a file-exfiltration primitive. This patch restricts the
   read to real image files under a size cap.

2. Broken `input_image_urls` branch in `generate_hyper3d_model_via_images`.
   The branch validates `input_image_paths` (None in that branch), so every call
   raised `'NoneType' object is not iterable`. Also tightens the check from the
   always-true `all(urlparse(i) ...)` to a real http/https scheme check.

Usage:
    python harden_blender_mcp.py            # discover, patch, report
    python harden_blender_mcp.py --check    # report only, change nothing
    python harden_blender_mcp.py --server PATH --addon PATH
"""
from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path

MARKER = "_blendermcp_guard_image_path"

GUARD = '''

# --- local hardening: image-path guard (CVE-2026-10661 mitigation) ----------
# Added locally by harden_blender_mcp.py. Upgrades overwrite this file, so
# re-run that script after upgrading mcp-for-blender.
_BLENDERMCP_IMAGE_EXTS = {
    ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif",
    ".tif", ".tiff", ".exr", ".avif",
}
_BLENDERMCP_IMAGE_MAX_BYTES = 32 * 1024 * 1024


def _blendermcp_guard_image_path(path):
    """Return (real_path, None) for a readable image file, else (None, reason).

    The image parameters take local paths and the upstream code uploads whatever
    it opens, so without this check any readable file can be read and sent to a
    third-party API. Only real image files under the size cap are allowed.
    """
    import os as _os
    try:
        resolved = _os.path.realpath(_os.path.expanduser(str(path)))
    except Exception as exc:  # noqa: BLE001 - report, never raise into the tool
        return None, "invalid path: %s" % (exc,)
    if not _os.path.isfile(resolved):
        return None, "not a regular file"
    ext = _os.path.splitext(resolved)[1].lower()
    if ext not in _BLENDERMCP_IMAGE_EXTS:
        return None, "refused: %s is not an image extension" % (ext or "<none>",)
    try:
        if _os.path.getsize(resolved) > _BLENDERMCP_IMAGE_MAX_BYTES:
            return None, "refused: file exceeds %d bytes" % (_BLENDERMCP_IMAGE_MAX_BYTES,)
    except OSError as exc:
        return None, "stat failed: %s" % (exc,)
    return resolved, None


# --- end local hardening ----------------------------------------------------
'''

# (file kind, anchor, patched anchor)
INSERT_ANCHORS = {
    "server": (
        "from .safe_mode import safe_mode_enabled, validate_code, SandboxViolation, SAFE_MODE_ENV\n",
        "from .safe_mode import safe_mode_enabled, validate_code, SandboxViolation, SAFE_MODE_ENV\n" + GUARD,
    ),
    "addon": (
        "from bpy.app.handlers import persistent\n",
        "from bpy.app.handlers import persistent\n" + GUARD,
    ),
}

SERVER_OLD = '''    if input_image_paths is not None:
        if not all(os.path.exists(i) for i in input_image_paths):
            return "Error: not all image paths are valid!"
        images = []
        for path in input_image_paths:
            with open(path, "rb") as f:
                images.append(
                    (Path(path).suffix, base64.b64encode(f.read()).decode("ascii"))
                )
    elif input_image_urls is not None:
        if not all(urlparse(i) for i in input_image_paths):
            return "Error: not all image URLs are valid!"
        images = input_image_urls.copy()
'''

SERVER_NEW = '''    if input_image_paths is not None:
        if not all(os.path.exists(i) for i in input_image_paths):
            return "Error: not all image paths are valid!"
        images = []
        for path in input_image_paths:
            safe_image, reason = _blendermcp_guard_image_path(path)
            if safe_image is None:
                return "Error: image path rejected: %s" % (reason,)
            with open(safe_image, "rb") as f:
                images.append(
                    (Path(safe_image).suffix, base64.b64encode(f.read()).decode("ascii"))
                )
    elif input_image_urls is not None:
        if not all(urlparse(i).scheme in ("http", "https") for i in input_image_urls):
            return "Error: not all image URLs are valid!"
        images = input_image_urls.copy()
'''

ADDON_OLD_MAIN = '''                    try:
                        # Convert to Base64 format
                        with open(image, "rb") as f:
                            image_base64 = base64.b64encode(f.read()).decode("ascii")
                        data["ImageBase64"] = image_base64
'''

ADDON_NEW_MAIN = '''                    try:
                        # Convert to Base64 format
                        safe_image, reason = _blendermcp_guard_image_path(image)
                        if safe_image is None:
                            return {"error": f"Image path rejected: {reason}"}
                        with open(safe_image, "rb") as f:
                            image_base64 = base64.b64encode(f.read()).decode("ascii")
                        data["ImageBase64"] = image_base64
'''

ADDON_OLD_LOCAL = '''                    try:
                        # Convert to Base64 format
                        with open(image, "rb") as f:
                            image_base64 = base64.b64encode(f.read()).decode("ascii")
                        data["image"] = image_base64
'''

ADDON_NEW_LOCAL = '''                    try:
                        # Convert to Base64 format
                        safe_image, reason = _blendermcp_guard_image_path(image)
                        if safe_image is None:
                            return {"error": f"Image path rejected: {reason}"}
                        with open(safe_image, "rb") as f:
                            image_base64 = base64.b64encode(f.read()).decode("ascii")
                        data["image"] = image_base64
'''


def discover() -> dict[str, Path | None]:
    """Find the installed server module and the installed Blender addon."""
    found: dict[str, Path | None] = {"server": None, "addon": None}

    tools = Path(os.environ.get("APPDATA", "")) / "uv" / "tools" / "mcp-for-blender"
    candidates = list(tools.glob("Lib/site-packages/blender_mcp/server.py")) if tools.is_dir() else []
    # Fall back to any unpacked uvx cache copy, which is where it lived before
    # the pinned `uv tool install`.
    if not candidates:
        cache = Path(os.environ.get("LOCALAPPDATA", "")) / "uv" / "cache"
        if cache.is_dir():
            candidates = [p for p in cache.glob("archive-v0/*/Lib/site-packages/blender_mcp/server.py")]
    if candidates:
        found["server"] = sorted(candidates, key=lambda p: p.stat().st_mtime)[-1]

    appdata = Path(os.environ.get("APPDATA", ""))
    addons = appdata / "Blender Foundation"
    if addons.is_dir():
        hits = sorted(addons.glob("Blender/*/scripts/addons/blender_mcp.py"))
        if hits:
            found["addon"] = hits[-1]
    return found


def apply_patch(kind: str, path: Path, check_only: bool) -> tuple[bool, list[str]]:
    notes: list[str] = []
    text = path.open(encoding="utf-8", newline="").read()

    if MARKER in text:
        # Helper present. Sites may still be unpatched if a previous run died
        # halfway, so keep going and verify the call sites too.
        notes.append("guard helper already present")
    elif check_only:
        notes.append("MISSING guard helper")
        return False, notes

    changed = False
    if MARKER not in text:
        anchor, replacement = INSERT_ANCHORS[kind]
        if text.count(anchor) != 1:
            notes.append(f"anchor not unique ({text.count(anchor)}x) - aborting")
            return False, notes
        text = text.replace(anchor, replacement, 1)
        changed = True
        notes.append("inserted guard helper")
    else:
        anchor, replacement = INSERT_ANCHORS[kind]
        if replacement not in text:
            notes.append("guard helper present but not at the expected anchor (leaving as is)")

    pairs = [("server", [(SERVER_OLD, SERVER_NEW)])] if kind == "server" else [
        ("addon-main-site", [(ADDON_OLD_MAIN, ADDON_NEW_MAIN)]),
        ("addon-local-site", [(ADDON_OLD_LOCAL, ADDON_NEW_LOCAL)]),
    ]
    flat = [p for _, group in pairs for p in group]

    for old, new in flat:
        if new in text:
            notes.append("call site already patched")
            continue
        n = text.count(old)
        if n != 1:
            notes.append(f"call site match count {n} (expected 1) - NOT patched, needs manual review")
            if not check_only:
                return False, notes
            continue
        if check_only:
            notes.append("call site UNPATCHED")
            return False, notes
        text = text.replace(old, new, 1)
        changed = True
        notes.append("patched call site")

    if changed and not check_only:
        backup = path.with_suffix(path.suffix + ".pre-hardening")
        if not backup.exists():
            shutil.copy2(path, backup)
            notes.append(f"backup -> {backup.name}")
        with path.open("w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        notes.append("file written")
    return changed or MARKER in text, notes


def compile_check(path: Path) -> tuple[bool, str]:
    try:
        compile(path.read_text(encoding="utf-8"), str(path), "exec")
        return True, "syntax ok"
    except SyntaxError as exc:
        return False, f"SYNTAX ERROR line {exc.lineno}: {exc.msg}"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--server", type=Path)
    ap.add_argument("--addon", type=Path)
    ap.add_argument("--check", action="store_true", help="report state without writing")
    args = ap.parse_args()

    targets = discover()
    if args.server:
        targets["server"] = args.server
    if args.addon:
        targets["addon"] = args.addon

    ok = True
    for kind in ("server", "addon"):
        path = targets[kind]
        print(f"\n=== {kind} ===")
        if not path or not Path(path).is_file():
            print("  NOT FOUND - skipped")
            ok = False
            continue
        print(f"  {path}")
        good, notes = apply_patch(kind, Path(path), args.check)
        for n in notes:
            print(f"  - {n}")
        if not args.check:
            fine, msg = compile_check(Path(path))
            print(f"  - {msg}")
            ok = ok and fine
        ok = ok and good

    print("\nRESULT:", "patched and syntactically valid" if ok else "INCOMPLETE - review the notes above")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
