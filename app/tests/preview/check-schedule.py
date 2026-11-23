"""日程事件块的尺寸体检：内容是否被裁掉、背景是否包不住文字。"""

import json
import os

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.abspath(os.path.join(APP, "..", ".tmp", "preview"))

JS = """
() => {
  const out = [];
  for (const el of document.querySelectorAll('.sch-event')) {
    const rect = el.getBoundingClientRect();
    out.push({
      text: (el.innerText || '').replace(/\\n/g, ' | '),
      height: Math.round(rect.height),
      scrollH: el.scrollHeight,
      // flex 子项会被压缩到容器高度，scrollHeight 看不出问题；
      // 真正的判据是子元素底边有没有越过容器底边。
      clipped: [...el.children].some((c) => c.getBoundingClientRect().bottom > rect.bottom + 0.5),
      bg: getComputedStyle(el).backgroundColor,
      top: Math.round(rect.top)
    });
  }
  return out;
}
"""


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
        ctx.add_init_script(path=os.path.join(HERE, "fixtures.js"))
        with open(os.path.join(APP, "..", ".tmp", "preview", "demo-data.json"), encoding="utf-8") as f:
            ctx.add_init_script("window.__DEMO__ = " + f.read())
        ctx.add_init_script("window.__MOCK_MODE__='demo';try{localStorage.setItem('zhishu.themeMode','light')}catch(e){}")
        page = ctx.new_page()
        page.goto(f"{BASE}/#/schedule", wait_until="domcontentloaded")
        page.wait_for_timeout(1800)
        rows = page.evaluate(JS)
        print(f"共 {len(rows)} 个事件块")
        for r in rows:
            flag = '  ← 内容被裁' if r["clipped"] else ''
            print(f"   高 {r['height']:>3} 内容 {r['scrollH']:>3}  「{r['text'][:38]}」{flag}")
        if rows:
            page.locator(".sch-event").first.screenshot(path=os.path.join(OUT, "sch-event-clip.png"))
        browser.close()


main()
