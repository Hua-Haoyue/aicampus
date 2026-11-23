"""打开一封邮件，检查阅读区：正文、附件、AI 摘要、证据定位。

列表页在截图里看着正常，正文区却可能整块空白（iframe srcdoc 没设高度、
sanitize 把内容吃掉、附件列表溢出）。这条路径之前没被巡检覆盖过。
"""

import json
import os

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.abspath(os.path.join(APP, "..", ".tmp", "preview"))

JS = """
() => {
  const q = (sel) => document.querySelector(sel);
  const frame = q('.mail-body-frame');
  let frameInfo = null;
  if (frame) {
    const r = frame.getBoundingClientRect();
    frameInfo = { w: Math.round(r.width), h: Math.round(r.height), src: frame.getAttribute('srcdoc') ? 'srcdoc' : frame.getAttribute('src') };
  }
  const reading = q('.mail-reading');
  return {
    title: q('.mail-reading-title')?.innerText?.trim() || '',
    hasReading: Boolean(reading),
    readingH: reading ? Math.round(reading.getBoundingClientRect().height) : 0,
    frame: frameInfo,
    attachRows: document.querySelectorAll('.mail-attach-row').length,
    evidenceRows: document.querySelectorAll('.mail-evidence-row').length,
    detailBlocks: document.querySelectorAll('.mail-detail-block').length,
    bodyText: (reading?.innerText || '').trim().slice(0, 200)
  };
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
        ctx.add_init_script("window.__MOCK_MODE__='demo'")
        page = ctx.new_page()
        page.on("pageerror", lambda e: print("PAGEERROR", e))
        page.goto(f"{BASE}/#/mail", wait_until="domcontentloaded")
        page.wait_for_timeout(1800)

        rows = page.locator("tr.mail-row")
        print("列表行数:", rows.count())
        rows.first.click()
        page.wait_for_timeout(1200)

        info = page.evaluate(JS)
        print(json.dumps(info, ensure_ascii=False, indent=2))
        page.screenshot(path=os.path.join(OUT, "mail-detail.png"))

        # 证据「在正文中定位」：点一下看会不会跳 / 报错
        loc = page.get_by_text("在正文中定位").first
        if loc.count():
            loc.click()
            page.wait_for_timeout(600)
            inner = page.frame_locator(".mail-body-frame")
            print("正文里的证据标记数:", inner.locator("mark.mail-ev").count())
            print("被激活的高亮数:", inner.locator("mark.mail-ev-active").count())
        browser.close()


main()
