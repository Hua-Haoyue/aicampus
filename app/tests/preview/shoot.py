"""逐页打开渲染层，截图并收集控制台报错、横向溢出、空页面。

用法：python tests/preview/shoot.py [--mode empty|demo] [--width 1440] [--theme light|dark]
产物：.tmp/preview/<mode>-<theme>/<page>.png 与 report.json
"""

import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
OUT_ROOT = os.path.join(APP, "..", ".tmp", "preview")

PAGES = [
    ("jarvis", "/jarvis"),
    ("benchmark", "/benchmark"),
    ("mail", "/mail"),
    ("panel", "/panel"),
    ("schedule", "/schedule"),
    ("todo", "/todo"),
    ("collection", "/collection"),
    ("daily", "/daily"),
    ("settings", "/settings"),
    ("ai-settings", "/jarvis/settings"),
]


def arg(name, default):
    if f"--{name}" in sys.argv:
        return sys.argv[sys.argv.index(f"--{name}") + 1]
    return default


def main():
    mode = arg("mode", "empty")
    width = int(arg("width", "1440"))
    height = int(arg("height", "900"))
    theme = arg("theme", "light")
    out_dir = os.path.join(OUT_ROOT, f"{mode}-{theme}-{width}x{height}")
    os.makedirs(out_dir, exist_ok=True)

    mock_path = os.path.join(HERE, "api-mock.js")
    report = []

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": width, "height": height}, device_scale_factor=1)
        ctx.add_init_script(path=mock_path)
        if mode == "demo":
            demo_json = os.path.join(APP, "..", ".tmp", "preview", "demo-data.json")
            with open(demo_json, encoding="utf-8") as f:
                ctx.add_init_script("window.__DEMO__ = " + f.read())
            # demo.db 只有对标相关的表，其余页面靠 fixtures.js 的合成数据才有内容
            ctx.add_init_script(path=os.path.join(HERE, "fixtures.js"))
        ctx.add_init_script(
            "window.__MOCK_MODE__=%s;try{localStorage.setItem('zhishu.themeMode','%s')}catch(e){}"
            % (json.dumps(mode), theme)
        )
        page = ctx.new_page()
        errors = []
        page.on("console", lambda m: errors.append({"type": m.type, "text": m.text}) if m.type in ("error",) else None)
        page.on("pageerror", lambda e: errors.append({"type": "pageerror", "text": str(e), "stack": (getattr(e, "stack", "") or "")[:900]}))

        only = arg("only", "")
        targets = [x for x in PAGES if not only or x[0] in only.split(",")]
        for name, route in targets:
            errors.clear()
            # 带变化的 query 强制整页重载：hash 路由切换不会重建文档，
            # 上一页若崩了 React 树已卸载，后面每页都会是一片空白，看着像"这页也坏了"。
            url = f"{BASE}/?p={name}&t={int(time.time() * 1000)}#{route}"
            try:
                page.goto(url, wait_until="domcontentloaded", timeout=20000)
                page.wait_for_timeout(1200)
                try:
                    page.wait_for_load_state("networkidle", timeout=6000)
                except Exception:
                    pass
                page.wait_for_timeout(600)

                metrics = page.evaluate(
                    """() => {
                    const de = document.scrollingElement || document.documentElement;
                    const root = document.getElementById('root');
                    const text = (root ? root.innerText : '').trim();
                    return {
                        scrollW: de.scrollWidth, clientW: de.clientWidth,
                        scrollH: de.scrollH || de.scrollHeight, clientH: de.clientHeight,
                        textLen: text.length,
                        head: text.slice(0, 120)
                    };
                }"""
                )
                page.screenshot(path=os.path.join(out_dir, f"{name}.png"), full_page=False)
                report.append(
                    {
                        "page": name,
                        "route": route,
                        "hOverflow": metrics["scrollW"] - metrics["clientW"],
                        "vOverflow": metrics["scrollH"] - metrics["clientH"],
                        "textLen": metrics["textLen"],
                        "head": metrics["head"].replace("\n", " / "),
                        "errors": errors[:8],
                    }
                )
            except Exception as e:  # 页面打不开也要留痕，不能静默跳过
                report.append({"page": name, "route": route, "fatal": str(e), "errors": errors[:8]})

        browser.close()

    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    print(f"{'page':<12}{'hOver':>7}{'vOver':>7}{'chars':>7}  errors")
    for r in report:
        if "fatal" in r:
            print(f"{r['page']:<12}{'FATAL':>7}  {r['fatal'][:80]}")
            continue
        print(f"{r['page']:<12}{r['hOverflow']:>7}{r['vOverflow']:>7}{r['textLen']:>7}  {len(r['errors'])}")
        for e in r["errors"][:2]:
            print(f"    [{e['type']}] {e['text'][:150]}")
            if e.get("stack"):
                for line in e["stack"].splitlines()[:6]:
                    print("        " + line.strip()[:140])
    print("\n截图目录:", out_dir)


if __name__ == "__main__":
    main()
