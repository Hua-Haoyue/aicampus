"""连上正在运行的 Electron（CDP），逐页截图并抓控制台报错。

前提：应用以 --remote-debugging-port=9222 启动，且用的是隔离的 APPDATA。
用法：python tests/preview/e2e-shoot.py [--port 9222] [--tag demo]
"""

import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(APP, "..", ".tmp", "preview")

NAV = [
    ("jarvis", "JARVIS"),
    ("benchmark", "公众号对标"),
    ("mail", "邮件"),
    ("panel", "面板"),
    ("schedule", "日程"),
    ("todo", "待办"),
    ("collection", "资料"),
    ("daily", "日报"),
    ("settings", "设置"),
]


def arg(name, default):
    return sys.argv[sys.argv.index(f"--{name}") + 1] if f"--{name}" in sys.argv else default


port = arg("port", "9222")
tag = arg("tag", "demo")
out_dir = os.path.join(OUT, f"e2e-{tag}")
os.makedirs(out_dir, exist_ok=True)

report = []
with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
    ctx = browser.contexts[0]
    page = ctx.pages[0] if ctx.pages else ctx.new_page()

    errors = []
    page.on("console", lambda m: errors.append({"type": m.type, "text": m.text}) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append({"type": "pageerror", "text": str(e)}))

    for key, label in NAV:
        errors.clear()
        try:
            # 用真实点击侧栏，而不是改 hash：顺带验证导航本身能用
            item = page.locator(f".ant-menu-item:has-text('{label}')").first
            if item.count() > 0:
                item.click(timeout=5000)
            else:
                page.evaluate(f"location.hash = '#/{key}'")
            page.wait_for_timeout(1400)
            metrics = page.evaluate(
                """() => {
                const de = document.scrollingElement || document.documentElement;
                const text = document.body.innerText.trim();
                return { scrollW: de.scrollWidth, clientW: de.clientWidth,
                         textLen: text.length, head: text.slice(0, 100).replace(/\\n/g, ' / ') };
            }"""
            )
            page.screenshot(path=os.path.join(out_dir, f"{key}.png"))
            report.append(
                {
                    "page": key,
                    "hOverflow": metrics["scrollW"] - metrics["clientW"],
                    "textLen": metrics["textLen"],
                    "head": metrics["head"],
                    "errors": errors[:6],
                }
            )
        except Exception as e:
            report.append({"page": key, "fatal": str(e)[:200], "errors": errors[:6]})

with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as f:
    json.dump(report, f, ensure_ascii=False, indent=2)

print(f"{'page':<12}{'hOver':>7}{'chars':>7}  errors")
for r in report:
    if "fatal" in r:
        print(f"{r['page']:<12}{'FATAL':>7}  {r['fatal'][:90]}")
        continue
    print(f"{r['page']:<12}{r['hOverflow']:>7}{r['textLen']:>7}  {len(r['errors'])}")
    for e in r["errors"][:2]:
        print(f"    [{e['type']}] {e['text'][:140]}")
print("\n截图目录:", out_dir)
