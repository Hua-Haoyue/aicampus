"""列出一个页面加载过程中所有非 2xx 的请求，用来定位 404 资源。"""

import os
import sys

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
route = sys.argv[1] if len(sys.argv) > 1 else "/jarvis"

bad = []
with sync_playwright() as p:
    b = p.chromium.launch(channel="msedge", headless=True)
    ctx = b.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
    page = ctx.new_page()
    page.on("response", lambda r: bad.append((r.status, r.url)) if r.status >= 400 else None)
    page.on("requestfailed", lambda r: bad.append(("FAILED", r.url + " :: " + str(r.failure))))
    page.goto(f"{BASE}/?x={os.getpid()}#{route}", wait_until="domcontentloaded")
    page.wait_for_timeout(2500)
    b.close()

for status, url in bad:
    print(status, url[:160])
print("共", len(bad), "条")
