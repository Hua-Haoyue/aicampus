"""收集每个页面在控制台里的警告（warning / error），不含网络噪音。

React 的 key 重复、antd 的属性弃用、无效的 DOM 嵌套，都只在这里露头，
截图上完全看不出来。
"""

import os
import sys

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))

ROUTES = {
    "jarvis": "/jarvis",
    "benchmark": "/benchmark",
    "mail": "/mail",
    "panel": "/panel",
    "schedule": "/schedule",
    "todo": "/todo",
    "collection": "/collection",
    "daily": "/daily",
    "settings": "/settings",
    "ai-settings": "/jarvis/settings",
}

IGNORE = (
    "Failed to load resource",
    "Download the React DevTools",
    "[vite]",
    "ExperimentalWarning",
)


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "demo"
    only = sys.argv[2].split(",") if len(sys.argv) > 2 else list(ROUTES)
    seen = {}
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
        ctx.add_init_script(path=os.path.join(HERE, "fixtures.js"))
        with open(os.path.join(APP, "..", ".tmp", "preview", "demo-data.json"), encoding="utf-8") as f:
            ctx.add_init_script("window.__DEMO__ = " + f.read())
        ctx.add_init_script("window.__MOCK_MODE__=%r" % mode)
        page = ctx.new_page()
        logs = []
        page.on("console", lambda m: logs.append((m.type, m.text)) if m.type in ("warning", "error") else None)
        for name in only:
            logs.clear()
            page.goto(f"{BASE}/?p={name}#{ROUTES[name]}", wait_until="domcontentloaded")
            page.wait_for_timeout(1800)
            for kind, text in logs:
                if any(x in text for x in IGNORE):
                    continue
                key = text[:180]
                seen.setdefault(key, set()).add(name)
        browser.close()

    print(f"== {mode} 模式下的控制台警告（去重后 {len(seen)} 条）")
    for text, pages in seen.items():
        print(f"   [{','.join(sorted(pages))}] {text}")


main()
