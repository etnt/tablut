#!/usr/bin/env python3
"""Build the completely offline, single-file Tablut game."""
from base64 import b64encode
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parent
TARGET = "wasm32-unknown-unknown"


def main() -> None:
    subprocess.run(
        ["cargo", "build", "--release", "--target", TARGET],
        cwd=ROOT,
        check=True,
    )
    wasm_path = ROOT / "target" / TARGET / "release" / "tablut_engine.wasm"
    optimized_path = wasm_path.with_suffix(".optimized.wasm")
    wasm_opt = shutil.which("wasm-opt")
    if wasm_opt:
        subprocess.run(
            [wasm_opt, "-Oz", "--strip-debug", str(wasm_path), "-o", str(optimized_path)],
            cwd=ROOT,
            check=True,
        )
        wasm_path = optimized_path

    template = (ROOT / "web" / "template.html").read_text()
    css = (ROOT / "web" / "styles.css").read_text()
    javascript = (ROOT / "web" / "app.js").read_text()
    encoded_wasm = b64encode(wasm_path.read_bytes()).decode("ascii")
    html = (
        template.replace("__INLINE_CSS__", css)
        .replace("__INLINE_JS__", javascript)
        .replace("__WASM_BASE64__", encoded_wasm)
    )
    for placeholder in ("__INLINE_CSS__", "__INLINE_JS__", "__WASM_BASE64__"):
        if placeholder in html:
            raise RuntimeError(f"Unreplaced template placeholder: {placeholder}")
    output = ROOT / "index.html"
    output.write_text(html)
    print(f"Built {output} ({output.stat().st_size:,} bytes; embedded Wasm: {wasm_path.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
