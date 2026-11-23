"""检查 React 挂载前的启动骨架：深色偏好下不该是浅色。

做法：拦掉入口模块，让 React 永远不挂载，只剩 index.html 里的静态骨架，
然后截图 + 读几个计算样式。
"""

import os
import sys

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".tmp", "preview"))


def probe(page, theme):
    page.add_init_script("try{localStorage.setItem('zhishu.themeMode','%s')}catch(e){}" % theme)
    page.route("**/src/main.tsx*", lambda route: route.abort())
    page.goto(f"{BASE}/?boot={theme}", wait_until="domcontentloaded")
    page.wait_for_timeout(400)
    styles = page.evaluate(
        """() => {
        const shell = document.getElementById('boot-shell');
        const side = document.querySelector('.boot-side');
        const cs = getComputedStyle(shell);
        return {
          theme: document.documentElement.dataset.theme,
          shellBg: cs.backgroundColor,
          shellColor: cs.color,
          sideBg: getComputedStyle(side).backgroundColor,
          visible: cs.display !== 'none'
        };
    }"""
    )
    path = os.path.join(OUT, f"boot-{theme}.png")
    page.screenshot(path=path)
    print(theme, styles, "->", path)


def main():
    os.makedirs(OUT, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        for theme in ("light", "dark", "system"):
            ctx = browser.new_context(viewport={"width": 1100, "height": 700})
            probe(ctx.new_page(), theme)
            ctx.close()
        browser.close()


main()
