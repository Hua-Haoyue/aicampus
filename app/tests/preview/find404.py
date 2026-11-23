"""抓出巡检时反复出现的 404 到底是谁。

用法：python tests/preview/find404.py [page1,page2]
"""

import sys
import time

from playwright.sync_api import sync_playwright

import os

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


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else ",".join(ROUTES)
    mode = sys.argv[2] if len(sys.argv) > 2 else "empty"
    targets = [x for x in only.split(",") if x in ROUTES]
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
        ctx.add_init_script("window.__MOCK_MODE__=%r" % mode)
        page = ctx.new_page()
        bad = []

        def on_response(r):
            if r.status >= 400:
                bad.append((r.status, r.url, r.request.resource_type))

        def on_failed(r):
            bad.append(("FAILED", r.url, r.failure))

        page.on("response", on_response)
        page.on("requestfailed", on_failed)

        for name in targets:
            bad.clear()
            url = f"{BASE}/?p={name}&t={int(time.time() * 1000)}#{ROUTES[name]}"
            page.goto(url, wait_until="domcontentloaded", timeout=20000)
            page.wait_for_timeout(1800)
            print(f"[{name}] {len(bad)} 个失败")
            for item in bad:
                print("   ", item)
        browser.close()


main()
