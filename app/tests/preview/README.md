# 渲染层巡检

把渲染层单独跑起来，用浏览器（系统 Edge 内核）看界面、点界面、量尺寸。
目的不是替代真机验收，而是把「十页 × 三种数据形态 × 深浅两色」这种人工点不完的活变成一条命令。

## 起服务

```bash
cd app
npx vite --config tests/preview/vite.preview.config.mts   # 监听 5199
```

## 常用命令

```bash
python tests/preview/shoot.py --mode demo --theme light            # 截图 + 溢出/报错统计
python tests/preview/shoot.py --mode demo --theme dark --width 1024 --height 700
python tests/preview/smoke.py                                      # 真点一遍：翻页/切页签/建待办…
python tests/preview/contrast.py mail dark demo 4.5                 # 对比度低于 4.5 的文字
python tests/preview/warnings.py demo                               # 控制台警告（去重）
python tests/preview/check-ime.py                                  # 输入法组合态下回车不误提交
python tests/preview/check-mail-detail.py                          # 邮件正文/附件/证据定位
python tests/preview/check-schedule.py                             # 日程事件块是否被裁
python tests/preview/check-appearance.py                           # 设置里的主题开关真的生效
python tests/preview/bootcheck.py                                  # React 挂载前的启动骨架配色
python tests/preview/a11y.py                                       # 没有可及名称的按钮
```

产物默认写到 `.tmp/preview/<mode>-<theme>-<宽>x<高>/`。

## 数据形态

| 模式 | 含义 |
| --- | --- |
| `empty` | 主进程正常但没有任何数据，看空状态 |
| `demo` | 真实对标数据（`gen-demo-data.cjs` 从 `resources/demo.db` 导出）+ `fixtures.js` 的合成数据 |
| `error` | 所有 IPC 都 reject，看「后端挂了」时界面怎么说话 |
| `crash` | 返回形状错误的数据（该是数组的字段给 null），看会不会被一个字段拖垮 |

`demo.db` 只有对标相关的表，邮件 / 面板 / 待办 / 资料 / 日报靠 `fixtures.js` 编数据。
形状要照抄 `src/shared` 下的类型——少一个数组，页面就会在 `.map` / `.length` 上崩，
那种崩溃是脚手架的问题，别当成应用缺陷去改产品代码。

## 坑

- **本机不要用 `p.chromium.launch()`**：Playwright 自带 Chromium 没下完过，一律 `channel="msedge"`。
- hash 路由下换页必须带不同的 query（`?p=name&t=时间戳`）强制整页重载，
  否则前一页崩了 React 树已卸载，后面每页都是空白，看着像「这页也坏了」。
- 注入脚本有先后：`api-mock.js` 会按 `window.__KEEP_GUIDE__` 决定要不要标记「看过引导」，
  要测引导页，这个标记必须**先于** mock 注入。
- iframe 里的元素（邮件正文）要用 `frame_locator`，`page.locator` 找不到。
