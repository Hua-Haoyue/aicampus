```
<p align="center">
  <img src="docs/assets/banner.jpg" alt="知枢 · 高校活动对标" width="680"/>
</p>

<p align="center">
  <b>看到别的学校怎么办活动，不用一篇篇翻推文。</b><br/>
  面向高校学生工作对标工作台：一句话检索各校活动，自动抽取信息、横向对比，生成带原文链接的对标简报。
</p>

<p align="center">
  <a href="[https://github.com/ciqiongovo/aicampus/releases](https://github.com/ciqiongovo/aicampus/releases)"><img src="[https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD%E4%BD%93%E9%AA%8C-Releases-1d1d1f?style=for-the-badge](https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD%E4%BD%93%E9%AA%8C-Releases-1d1d1f?style=for-the-badge)" alt="下载体验"/></a>
</p>

<p align="center">
  <a href="LICENSE">
  <img src="[https://img.shields.io/badge/License-](https://img.shields.io/badge/License-)保留所有权利-yellow.svg?style=flat-square" alt="License"/>
  </a>
  <img src="[https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white](https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white)" alt="Electron"/>
  <img src="[https://img.shields.io/badge/React-TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white](https://img.shields.io/badge/React-TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)" alt="React+TS"/>
  <img src="[https://img.shields.io/badge/Node.js-22+-339933?style=flat-square&logo=node.js&logoColor=white](https://img.shields.io/badge/Node.js-22+-339933?style=flat-square&logo=node.js&logoColor=white)" alt="Node.js 22+"/>
  <img src="[https://img.shields.io/badge/](https://img.shields.io/badge/)数据来源-公众号公开推文-4285F4?style=flat-square" alt="公众号采集"/>
</p>

<p align="center">
  <a href="[https://github.com/ciqiongovo/aicampus/releases](https://github.com/ciqiongovo/aicampus/releases)">下载</a> · <a href="#-快速上手">快速上手</a> · <a href="#-功能">功能</a> · <a href="#-采集逻辑">采集逻辑</a> · <a href="#-字段说明">抽取字段</a> · <a href="#-开发构建">开发</a> · <a href="#-文档">文档</a>
</p>

---

## 🗞️ 简介
**知枢 · 高校活动对标**
想知道别的学校的学生会在办什么、怎么办的，打开它问一句话，几分钟出一份带原文链接的简报。

打开先是 JARVIS——能对话的助手，问它「这周有哪些学校在办迎新晚会」就行。
公众号采集是它的原料，和邮件一起放在「消息来源」里；日程、待办、资料在「工作台」。
本校默认是上海科技大学，可在设置里改。

## ✨ 别人怎么拿到它
结论：**打开 [Releases](https://github.com/ciqiongovo/aicampus/releases)，下载最新的 `ZhiShu-1.0.5.exe`，双击就能用。**

不需要安装、不需要装 Node、不需要联网。首次启动自带示例数据（13 所学校 / 39 场活动），
打开先看到对话页，示例数据已经铺好，问一句就能查；数据写在 `%APPDATA%\ZhiShu`，
不碰电脑上任何已有文件。

exe 没买代码签名证书，Windows 第一次打开可能弹「已保护你的电脑」：
点「更多信息」→「仍要运行」。

只想看结论、不想装软件：仓库里的 [`output/知枢-对标报告-示例.html`](output/知枢-对标报告-示例.html)
双击打开即可，Ctrl+P 存 PDF。

**源码也在这里**，想改功能直接改：推到 `main` 后，
[构建工作流](.github/workflows/build-release.yml) 会在 GitHub 的 Windows 机器上自动打包，
并更新 Release 里的那个 exe，不需要本地装环境。也可以在 Actions 页手动点「Run workflow」。

本地自己构建（Node 22）：
```bash
cd app
npm install
npm run dist:portable   # 产物在 app/release/
```

## 📌 打开之后

第一次打开会弹三步引导：怎么开口、消息从哪来、怎么出成果。引导右上角随时能再打开
（标题栏的问号），配模型也能从引导里直接跳过去。

左侧导航收成三档，不再把九个板块平铺：

| 位置 | 放什么 |
| --- | --- |
| **JARVIS**（最上面，启动页） | 直接说话：查对标库、读邮件、翻待办、看日报 |
| **消息来源** | 公众号对标、邮件 |
| **工作台** | 面板、日程、待办、资料 |
| **更多** | 日报 |

公众号对标从第一页挪到了「消息来源」——功能没少，只是不再假装这个软件只干采集这一件事。
JARVIS 现在能直接查对标库（按学校、关键词、活动类型、日期范围），问答里会带上学校和公众号。

## 📦 这一个文件里装了什么

`ZhiShu-1.0.5.exe` 是单文件便携版：程序、界面和一份干净示例库
（`app/resources/demo.db`，29 校 / 42 源 / 93 篇 / 39 场，只有对标数据，
没有邮件正文、账号和密钥）一起打进包里。首次启动时若本机还没有库，
就把示例库铺到 `%APPDATA%\ZhiShu\zhishu.db`；已经有库则一律不动。
之后数据都在那个目录，换电脑拷走即可，删掉 exe 不会删数据。

想要完全隔离（比如放 U 盘），在 exe 同目录建一个空的 `data\` 和
「知枢-便携数据.flag」，软件就只读写包内，不碰系统目录。

## ⚙️ 三步工作流

**① 选学校。**
界面上列了上海 29 所高校，本校（上科大）带紫色标。点某所学校的「一键采集」，
它按「校名＋学生会 / 团委 / 研究生会」这类常见写法去搜这个学校的公众号文章，搜到就顺手采正文、
抽字段（不想采就把「搜完顺手采正文」的开关关掉，只收链接）。
上科大用的是一批查证过的真名（上海科技大学学生会、上科大学工部团委、书院的天空……），不用猜。
每所学校几十秒——每个账号之间要停三五秒，搜太快会立刻被搜索引擎要求验证码。

懒得一所一所点，就用「补齐最缺的 5 所」：它自动挑出文章最少的那几所依次搜一遍，
中途撞上验证码会自己收工，并告诉你补到了哪几所。

**② 采内容。**
采集正文要真的把文章页渲染出来：公众号文章是 JS 外壳，直接抓源码拿不到字。
每篇间隔 2.5–5.5 秒，一次最多跑 20 篇，按钮上带括号数字告诉你还剩多少。
「跑完队列」会一直推到空为止（单次上限 200 篇），撞上验证码会自己停手。
手里有工具导出的整份文章列表（CSV / Excel）时，走「导入链接」：标题、时间、公众号名当场入库，
列表立刻能看到东西，只是类型、地点这些字段要等采集和抽取。
抽字段默认走规则（不需要模型 key）；配了模型之后会多出议程、特色环节、可迁移性这类更细的字段。

**③ 看结果。**
按学校、类型、时间、关键词筛，然后生成简报或并排对比。

简报抽屉分三页：

- **横向对比**——先把「谁和谁差在哪」摆出来。本校作为基准排第一行，规模、提前多久发预告、办在第几周、合办比例各占一列，下面配类型与宣传手段的分布。结论一律带数字。
- **同类活动**——按活动类型横向汇总，一场一张卡片，回答「我要办这一场，别人怎么办的」。样本不足时自动隐藏。
- **简报原文**——纯文本，可直接复制，支持导出 Markdown。

右上角「导出报告」出一份 HTML：样式全写在文件里，不引任何外部资源，双击就能看，Ctrl+P 直接印成 A4 交上去。别人电脑上能不能打开，不取决于他有没有网。

**两件数据清理的活。**
「公众号源」抽屉里有体检：默认列出不属于上海任何一所高校的号，勾选后一起删，删之前能逐个取消勾选。
每个号的学校也能改——「青春SUES」这种名字里没有校名的，认出来就归位，别当成垃圾删。
另外单篇详情里有一个「不是活动」按钮：规则抽取偶尔会把非活动推文误识别，点一下就把这条剔除，原文仍留在库里。

## 📡 数据从哪儿来，边界在哪

全部来自公开的公众号推文。没有接微信的任何私有接口，也没有做批量爬取。

- **两个搜索入口**：移动版百度（`m.baidu.com`）和搜狗微信搜索（`weixin.sogou.com`）。两家的索引收的东西不一样，只用一家会漏掉另一家有的，所以取并集。
- **百度这条必须给账号名加引号**：`site:mp.weixin.qq.com "上海科技大学学生会"`。不加引号会被拆成三个词去配，返回大量无关稿子。
- **搜狗这条会认号**：结果里按相关度混着别号的稿子，所以要按号名筛掉；认不出宁可报「没找到这个号」，也不拿官号数据充数。
- **百度配额是硬的**：一个出口 IP 大约连查 4–5 次就要凉一会儿。所以一次只查五六个账号，被拦就停手，界面直接提示「过 20–30 分钟再试」。
- **搜狗单个号最多 10 页约 100 条**，这是它的硬顶，翻第 11 页返回空。
- **搜到的都是「被收录的那部分」**，不是这个号的全部历史。要拿全量，使用外部工具导出后导入。

做不到的也不藏：原文删了标「原文已删」，正文全是图标「纯图」，时间没写写「原文未写」，周次是按日期推的就标「约」。

### 三条采集路径怎么选

| 想干什么 | 点哪里 | 花多久 | 拿到什么 |
| --- | --- | --- | --- |
| 快速看看某校有什么 | 学校卡片「一键采集」 | 十几秒 | 链接入队，正文要另点「跑完队列」 |
| 把一所学校采透 | 学校卡片「深采」 | 五六分钟 | 2 个号各 20 篇，正文当场入库 |
| 一次性铺开多所 | 「批量深采」 | 十几分钟到一两小时 | 依次跑，每篇正文都在库里 |
| 某个号的全量历史 | 「导入链接」选 CSV/Excel | 按篇数 | 工具导出多少就有多少 |

### 把某个号的历史翻全

搜索引擎补不上「历史列表」这块：一个号一年发几十条，被收录的常常只有个位数到几十条。
要真全量，先用外部工具导出列表，再把那份表格交给知枢。

1. 用工具导出表格（CSV 或 Excel 都行）。列名中英文都认：`title,url,time,...` 或 `公众号名称,文章标题,文章链接,发布时间,...`；
2. 界面「第二步 · 采内容」→「导入链接」→「选 CSV / Excel 文件」；
3. 表里带公众号名的话，会顺手建成一个「号」，并尽量从号名里认出学校；认不出就在抽屉里选归属学校；
4. 导入当场就能预览；要类型、地点、议程这些字段，再点「跑完队列」抓正文、抽字段。

分工是刻意的：工具负责「有哪些文章」，知枢负责「这些文章在办什么活动」。

## 📋 每场活动抽这些

| 字段 | 说明 |
| --- | --- |
| 活动类型 | 迎新晚会、毕业季活动、竞赛、讲座…… |
| 举办周次（约） | 按学期开学日推算，各校校历不同，只作参考 |
| 时间 / 时长 / 地点 / 规模 | 原文写了才填，不补 |
| 组织方式 / 协办 | 线下独办、与学院合办、需报名筛选…… |
| 面向 / 参与方式 / 宣传形式 |  |
| 议程 / 特色环节 | 议程是流程，特色是差异化亮点，两者分开 |
| 可迁移性 / 依据 | 现成条件可办 / 协调后可行 / 门槛较高 / 不适合搬，附一句话理由 |

## 📂 项目目录

```
app/                    桌面应用（Electron + React + TypeScript）
  src/main/services/benchmark/   采集、判定、抽取、横向对比、简报与报告
  src/renderer/src/modules/      界面
tools/bench/            命令行工具（与界面共用同一套 DAO 和判定）
docs/                   设计与口径文档
```

命令行能做同样的事，批量补数据时更省事：

```
node tools/bench/dist/cli.mjs stats
node tools/bench/dist/cli.mjs discover 复旦大学 --limit 5
node tools/bench/dist/cli.mjs fetch --limit 20
node tools/bench/dist/cli.mjs extract
node tools/bench/dist/cli.mjs brief --out brief.md
```

## 🛠️ 开发

```
cd app
npm install
npm run dev             # 开发模式
npm run typecheck       # 两端类型检查
npm run dist:portable   # 打免安装 exe
```

## 📚 文档

| 文件 | 内容 |
| --- | --- |
| [`docs/07-最终版口径对照.md`](docs/07-%E6%9C%80%E7%BB%88%E7%89%88%E5%8F%A3%E5%BE%84%E5%AF%B9%E7%85%A7.md) | 设计口径与代码的对应关系 |
| [`docs/04-软件能做什么.md`](docs/04-%E8%BD%AF%E4%BB%B6%E8%83%BD%E5%81%9A%E4%BB%80%E4%B9%88.md) | 功能清单，拆到「点一下会发生什么」 |
| [`docs/03-行政版改造构想.md`](docs/03-%E8%A1%8C%E6%94%BF%E7%89%88%E6%94%B9%E9%80%A0%E6%9E%84%E6%83%B3.md) | 模块级改造方案与采集路线实测记录 |

## 📄 许可

代码公开以便查看与二次开发，但未指定开源许可证（保留所有权利）。转载、二次分发或商用请先联系仓库维护者。

```

如果你想要，我还可以给你做一版**banner图占位注释、或者调整成更紧凑/更适合GitHub首页预览的版本**。
```
