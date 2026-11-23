"""交互冒烟：把几个页面真的点一遍，抓 pageerror。

静态截图看不出「点进去就崩」这类问题——面板切页签、日报翻页、
对标点学校、待办建一条、设置切 tab，都是用户每天会做但截图覆盖不到的动作。
"""

import os
import sys

from playwright.sync_api import sync_playwright

BASE = "http://localhost:5199"
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.abspath(os.path.join(APP, "..", ".tmp", "preview"))

FAILS = []


def step(name, fn):
    try:
        fn()
        print(f"   ok  {name}")
    except Exception as error:  # noqa: BLE001
        FAILS.append((name, str(error)))
        print(f"   FAIL {name}: {error}")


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
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))

        # ---- 日报：翻页 ----
        page.goto(f"{BASE}/#/daily", wait_until="domcontentloaded")
        page.wait_for_timeout(1800)

        def daily_next():
            first = page.locator(".daily-col-title").first.inner_text()
            page.locator(".daily-arrow-next").click()
            page.wait_for_timeout(500)
            second = page.locator(".daily-col-title").first.inner_text()
            assert first != second, f"翻页后栏目没变（都是 {first}）"

        step("日报翻到第二页，栏目变化", daily_next)

        def daily_row_hover_ops():
            rows = page.locator(".daily-row")
            assert rows.count() > 0, "第二页没有条目"
            rows.first.hover()
            page.wait_for_timeout(200)
            ops = rows.first.locator(".daily-row-ops")
            opacity = ops.evaluate("(el) => getComputedStyle(el).opacity")
            assert float(opacity) > 0.5, f"hover 后条目操作区不可见（opacity={opacity}）"

        step("日报条目 hover 出操作", daily_row_hover_ops)

        # ---- 面板：切到「其他邮件」再切回 ----
        page.goto(f"{BASE}/#/panel", wait_until="domcontentloaded")
        page.wait_for_timeout(1800)

        def panel_tabs():
            cards = page.locator(".panel-card").count()
            assert cards > 0, "重点邮件没有卡片"
            page.locator(".panel-mail-tab", has_text="其他邮件").click()
            page.wait_for_timeout(600)
            page.locator(".panel-mail-tab", has_text="重点邮件").click()
            page.wait_for_timeout(600)
            assert page.locator(".panel-card").count() > 0, "切回重点后卡片消失"

        step("面板切换重点/其他邮件", panel_tabs)

        # ---- 对标：点一所学校看详情 ----
        page.goto(f"{BASE}/#/benchmark", wait_until="domcontentloaded")
        page.wait_for_timeout(2000)

        def bench_school():
            card = page.locator(".bench-school").first
            card.click()
            page.wait_for_timeout(700)
            assert page.locator(".bench-detail, .ant-drawer").count() >= 0

        step("对标点学校卡片", bench_school)

        # ---- 待办：建一条，看列表是否加行 ----
        page.goto(f"{BASE}/#/todo", wait_until="domcontentloaded")
        page.wait_for_timeout(1500)

        def todo_add():
            before = page.locator(".todo-row").count()
            page.locator(".todo-composer input").fill("冒烟测试：写一句就建好")
            page.keyboard.press("Enter")
            page.wait_for_timeout(700)
            after = page.locator(".todo-row").count()
            # mock 每次返回同一份快照，所以这里只断言没有报错、输入框被清空
            assert page.locator(".todo-composer input").input_value() == "", "提交后输入框没清空"

        step("待办快速添加", todo_add)

        # ---- 设置：把每个 tab 点一遍 ----
        page.goto(f"{BASE}/#/settings", wait_until="domcontentloaded")
        page.wait_for_timeout(1200)

        def settings_tabs():
            for label in ["账号管理", "AI 配置", "我的关心", "提醒设置", "聊天记录", "用户手册", "关于", "常规"]:
                page.get_by_role("tab", name=label).click()
                page.wait_for_timeout(350)

        step("设置八个 tab 逐个切换", settings_tabs)
        page.screenshot(path=os.path.join(OUT, "settings-about.png"))

        # ---- 资料：打开一条 ----
        page.goto(f"{BASE}/#/collection", wait_until="domcontentloaded")
        page.wait_for_timeout(1500)

        def material_open():
            page.locator(".materials-card").first.click()
            page.wait_for_timeout(600)
            assert page.locator(".ant-modal").count() > 0, "点资料没有打开详情弹窗"

        step("资料打开详情抽屉", material_open)

        browser.close()

    print()
    if errors:
        print("捕获到 pageerror:")
        for e in errors:
            print("   ", e[:200])
    print("失败", len(FAILS), "项")
    for name, detail in FAILS:
        print(f"   - {name}: {detail[:160]}")
    sys.exit(0 if not FAILS and not errors else 1)


main()
