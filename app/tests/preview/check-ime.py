"""验证输入法组合态下按回车不会误提交。

做法：用 CDP 真的开一次 IME 组合（Input.imeSetComposition），再按回车。
组合中的回车是在选字，不该调到 todoCreateItem；组合结束后的回车应该调到。
只看接口有没有被调用，不看界面——空数据下界面本来就看不到新条目。
"""

import os

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))


def calls(page):
    return page.evaluate("() => window.__API_LOG__.slice()")


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        ctx.add_init_script(path=os.path.join(HERE, "api-mock.js"))
        ctx.add_init_script("window.__MOCK_MODE__='empty';window.__API_LOG__=[]")
        page = ctx.new_page()
        page.goto(f"{BASE}/#/todo", wait_until="domcontentloaded")
        page.wait_for_timeout(1500)

        composer = page.locator(".todo-composer input")
        composer.click()
        cdp = ctx.new_cdp_session(page)

        page.evaluate("() => { window.__API_LOG__.length = 0 }")
        cdp.send("Input.imeSetComposition", {"text": "jiaoyi", "selectionStart": 6, "selectionEnd": 6})
        page.wait_for_timeout(150)
        page.keyboard.press("Enter")
        page.wait_for_timeout(400)
        during = calls(page)

        cdp.send("Input.insertText", {"text": "交作业"})
        page.wait_for_timeout(150)
        page.keyboard.press("Enter")
        page.wait_for_timeout(500)
        after = calls(page)

        print("组合中回车后调用的接口:", during)
        print("正常回车后调用的接口:", after)
        ok = "todoCreateItem" not in during and "todoCreateItem" in after
        print("PASS" if ok else "FAIL")
        browser.close()


main()
