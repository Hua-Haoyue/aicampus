"""扫一遍当前页面里「用户能看见的文字」，按 WCAG 算对比度，报出最差的那些。

用法：python tests/preview/contrast.py <page> [theme] [mode]

比逐个写选择器可靠：不用猜类名，直接遍历可见文本节点，
自己算实心底色（往上找到第一个不透明背景），跳过纯装饰元素。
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
(minRatio) => {
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(',').map((x) => parseFloat(x));
    return { rgb: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 };
  };
  const bgOf = (el) => {
    let node = el;
    while (node) {
      const cs = getComputedStyle(node);
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0.95) return c.rgb;
      node = node.parentElement;
    }
    return parse(getComputedStyle(document.body).backgroundColor)?.rgb || [255, 255, 255];
  };
  const path = (el) => {
    const bits = [];
    let node = el;
    for (let i = 0; i < 4 && node && node !== document.body; i++) {
      const cls = (node.className && String(node.className).split(' ').filter(Boolean).slice(0, 2).join('.')) || '';
      bits.unshift(node.tagName.toLowerCase() + (cls ? '.' + cls : ''));
      node = node.parentElement;
    }
    return bits.join('>');
  };
  const visible = (el) => {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) < 0.5) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    if (r.bottom < 0 || r.top > innerHeight) return false;
    // 被 hidden 的板块不算
    let node = el;
    while (node) {
      if (node.hasAttribute && node.hasAttribute('hidden')) return false;
      node = node.parentElement;
    }
    return true;
  };

  const out = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  let node;
  while ((node = walker.nextNode())) {
    const text = (node.nodeValue || '').trim();
    if (text.length < 2) continue;
    const el = node.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    if (!fg || fg.a < 0.5) continue;
    const bg = bgOf(el);
    const l1 = lum(fg.rgb);
    const l2 = lum(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const size = parseFloat(cs.fontSize);
    const bold = parseInt(cs.fontWeight, 10) >= 600;
    const large = size >= 18.66 || (size >= 14 && bold);
    const need = large ? 3 : 4.5;
    if (ratio < Math.max(need, minRatio)) {
      out.push({
        sel: path(el),
        text: text.slice(0, 36),
        ratio: Math.round(ratio * 100) / 100,
        need,
        color: cs.color,
        bg: 'rgb(' + bg.join(',') + ')',
        size: cs.fontSize
      });
    }
  }
  out.sort((a, b) => a.ratio - b.ratio);
  return out.slice(0, 18);
}
"""


def main():
    page_name = sys.argv[1]
    theme = sys.argv[2] if len(sys.argv) > 2 else "light"
    mode = sys.argv[3] if len(sys.argv) > 3 else "demo"

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
        ctx.add_init_script(path=os.path.join(HERE, "fixtures.js"))
        with open(os.path.join(APP, "..", ".tmp", "preview", "demo-data.json"), encoding="utf-8") as f:
            ctx.add_init_script("window.__DEMO__ = " + f.read())
        ctx.add_init_script(
            "window.__MOCK_MODE__=%r;try{localStorage.setItem('zhishu.themeMode',%r)}catch(e){}" % (mode, theme)
        )
        page = ctx.new_page()
        page.goto(f"{BASE}/#%s" % ROUTES[page_name], wait_until="domcontentloaded")
        page.wait_for_timeout(2200)
        thresh = float(sys.argv[4]) if len(sys.argv) > 4 else 3.0
        rows = page.evaluate(JS, thresh)
        print(f"== {page_name} / {theme} / {mode}  （列出对比度低于 {thresh} 的文字）")
        if not rows:
            print("   没有")
        for r in rows:
            print(
                f"   {r['ratio']:>5} (需{r['need']})  {r['size']:<6} {r['color']:<22} on {r['bg']:<22} {r['sel'][:60]}\n        「{r['text']}」"
            )
        browser.close()


main()
