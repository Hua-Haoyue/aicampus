"""取指定元素的计算样式，判断对比度是否达标。"""

import json
import os
import sys

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
mock = os.path.join(HERE, "api-mock.js")

SELECTORS = sys.argv[1:] or [".app-header button", ".app-logo-title"]


def luminance(rgb):
    def ch(v):
        v = v / 255
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4

    r, g, b = rgb
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)


def parse(css):
    css = css.strip()
    if css.startswith("rgb"):
        nums = css[css.index("(") + 1 : css.index(")")].split(",")
        return tuple(float(n) for n in nums[:3])
    return None


with sync_playwright() as p:
    b = p.chromium.launch(channel="msedge", headless=True)
    ctx = b.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_init_script(path=mock)
    page = ctx.new_page()
    page.goto(f"{BASE}/?x=1#/jarvis", wait_until="domcontentloaded")
    page.wait_for_timeout(1500)

    for sel in SELECTORS:
        items = page.query_selector_all(sel)
        print(f"\n== {sel}  ({len(items)} 个)")
        for i, el in enumerate(items[:8]):
            info = el.evaluate(
                """(n) => {
                const s = getComputedStyle(n);
                const r = n.getBoundingClientRect();
                return {
                    text: (n.innerText||'').trim().slice(0, 20),
                    color: s.color, bg: s.backgroundColor, bgImage: s.backgroundImage.slice(0, 60),
                    fontSize: s.fontSize, w: Math.round(r.width), h: Math.round(r.height),
                    disabled: n.disabled === true
                };
            }"""
            )
            fg = parse(info["color"])
            bg = parse(info["bg"])
            ratio = ""
            if fg and bg:
                l1, l2 = luminance(fg), luminance(bg)
                if l2 > l1:
                    l1, l2 = l2, l1
                ratio = f"  contrast={((l1 + 0.05) / (l2 + 0.05)):.2f}"
            print(f"  [{i}] {info['text']!r} {info['w']}x{info['h']} color={info['color']} bg={info['bg']}{ratio}")
            if info["bgImage"] and info["bgImage"] != "none":
                print(f"       bgImage={info['bgImage']}")
    b.close()
