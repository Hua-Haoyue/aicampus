"""在 demo 数据下做一次「看真的」巡检：整页截图 + 关键区域放大。

用法：python tests/preview/explore.py
"""

import os

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(APP, "..", ".tmp", "preview", "explore")
os.makedirs(OUT, exist_ok=True)

demo = os.path.join(APP, "..", ".tmp", "preview", "demo-data.json")

with sync_playwright() as p:
    b = p.chromium.launch(channel="msedge", headless=True)
    ctx = b.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
    with open(demo, encoding="utf-8") as f:
        ctx.add_init_script("window.__DEMO__ = " + f.read())
    page = ctx.new_page()

    page.goto(f"{BASE}/?e=1#/benchmark", wait_until="domcontentloaded")
    page.wait_for_timeout(2000)

    # 整页（含滚动区外）
    page.screenshot(path=os.path.join(OUT, "benchmark-full.png"), full_page=True)

    row = page.evaluate(
        """() => {
        const de = document.scrollingElement || document.documentElement;
        return {scrollH: de.scrollHeight, clientH: de.clientHeight, scrollW: de.scrollWidth, clientW: de.clientWidth};
    }"""
    )
    print("页面尺寸", row)

    # 滚到文章表格
    page.evaluate("document.querySelector('.app-content').scrollTop = 620")
    page.wait_for_timeout(600)
    page.screenshot(path=os.path.join(OUT, "benchmark-table.png"))

    # 滚到底
    page.evaluate("document.querySelector('.app-content').scrollTop = 99999")
    page.wait_for_timeout(600)
    page.screenshot(path=os.path.join(OUT, "benchmark-bottom.png"))

    # 数据体检弹窗
    try:
        page.evaluate("document.querySelector('.app-content').scrollTop = 0")
        page.wait_for_timeout(300)
        page.get_by_role("button", name="数据体检").click(timeout=4000)
        page.wait_for_timeout(900)
        page.screenshot(path=os.path.join(OUT, "benchmark-audit.png"))
        page.keyboard.press("Escape")
    except Exception as e:
        print("数据体检打不开:", str(e)[:120])

    b.close()
print("输出目录:", OUT)
