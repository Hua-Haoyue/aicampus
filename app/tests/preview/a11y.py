"""检查每个页面上「只有图标、没有名字」的可点元素。

屏幕阅读器与键盘用户只能靠可及名称知道按钮是干什么的；一个只有 svg 图标的
按钮，如果没写 aria-label / title，读出来就是「按钮」。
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

JS = r"""
() => {
  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const t = labelledby.split(' ').map((id) => document.getElementById(id)?.innerText || '').join(' ').trim();
      if (t) return t;
    }
    const title = el.getAttribute('title');
    if (title && title.trim()) return title.trim();
    const text = (el.innerText || '').trim();
    if (text) return text;
    const img = el.querySelector('img[alt]');
    if (img && img.alt.trim()) return img.alt.trim();
    const sr = el.querySelector('.anticon')?.getAttribute('aria-label');
    if (sr) return sr;
    return '';
  };
  const out = [];
  const targets = document.querySelectorAll('button, a[href], [role="button"], [role="tab"], input[type="checkbox"], input[type="radio"]');
  for (const el of targets) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    let node = el;
    let hidden = false;
    while (node) {
      if (node.hasAttribute && node.hasAttribute('hidden')) { hidden = true; break; }
      node = node.parentElement;
    }
    if (hidden) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (!nameOf(el)) {
      out.push({
        tag: el.tagName.toLowerCase(),
        cls: String(el.className || '').slice(0, 70),
        html: el.outerHTML.replace(/\s+/g, ' ').slice(0, 110)
      });
    }
  }
  return out;
}
"""


def main():
    only = sys.argv[1].split(",") if len(sys.argv) > 1 else list(ROUTES)
    mode = sys.argv[2] if len(sys.argv) > 2 else "demo"
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
        ctx.add_init_script(path=os.path.join(HERE, "fixtures.js"))
        with open(os.path.join(APP, "..", ".tmp", "preview", "demo-data.json"), encoding="utf-8") as f:
            ctx.add_init_script("window.__DEMO__ = " + f.read())
        ctx.add_init_script("window.__MOCK_MODE__=%r" % mode)
        page = ctx.new_page()
        total = 0
        for name in only:
            page.goto(f"{BASE}/?p={name}#{ROUTES[name]}", wait_until="domcontentloaded")
            page.wait_for_timeout(1600)
            rows = page.evaluate(JS)
            total += len(rows)
            if rows:
                print(f"### {name}  无名可点元素 {len(rows)} 个")
                for r in rows[:10]:
                    print(f"    <{r['tag']} class=\"{r['cls']}\">  {r['html'][:100]}")
        print("合计", total)
        browser.close()


main()
