"""验证设置-常规里的外观开关真的生效（不是只有样子）。

点「深色」→ 根节点 data-theme 应为 dark、localStorage 应记住；
点「经典」→ data-palette 应为 classic；再点回浅色确认可逆。
"""

import json
import os

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.abspath(os.path.join(APP, "..", ".tmp", "preview"))


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
        ctx.add_init_script("window.__MOCK_MODE__='empty'")
        page = ctx.new_page()
        page.goto(f"{BASE}/#/settings", wait_until="domcontentloaded")
        page.wait_for_timeout(1200)

        state = lambda: page.evaluate(
            """() => ({
              theme: document.documentElement.dataset.theme,
              palette: document.documentElement.dataset.palette,
              storedMode: localStorage.getItem('zhishu.themeMode'),
              storedPalette: localStorage.getItem('zhishu.palette')
            })"""
        )
        print("初始:", state())

        # Segmented 的选项是 label 包一层，点文字即可
        page.get_by_text("深色", exact=True).click()
        page.wait_for_timeout(400)
        print("点深色后:", state())
        page.screenshot(path=os.path.join(OUT, "settings-appearance-dark.png"))

        page.get_by_text("经典", exact=True).click()
        page.wait_for_timeout(400)
        print("点经典后:", state())

        page.get_by_text("浅色", exact=True).click()
        page.wait_for_timeout(400)
        print("点浅色后:", state())

        final = state()
        ok = final["theme"] == "light" and final["storedMode"] == "light" and final["palette"] == "classic"
        print("PASS" if ok else "FAIL", json.dumps(final, ensure_ascii=False))
        browser.close()


main()
