<p align="center">
  <img src="app/resources/icon.png" alt="知枢 Logo" width="120"/>
</p>
<p align="center">
  <img src="docs/assets/banner.jpg" alt="知枢 · 高校活动对标" width="680"/>
</p>

<p align="center">
  <b>不用逐篇刷推文，就能看懂各校学生工作怎么做。</b><br/>
  高校学生工作对标工作台：一句话检索活动，自动抽取信息、横向对比，输出带原文溯源的对标简报
</p>

<p align="center">
  <a href="https://github.com/ciqiongovo/aicampus/releases">
    <img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD%E4%BD%93%E9%AA%8C-Releases-1d1d1f?style=for-the-badge" alt="下载体验"/>
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/License-保留所有权利-yellow.svg?style=flat-square" alt="License"/>
  <img src="https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron"/>
  <img src="https://img.shields.io/badge/React-TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="React+TS"/>
  <img src="https://img.shields.io/badge/Node.js-22+-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22+"/>
  <img src="https://img.shields.io/badge/%E6%95%B0%E6%8D%AE%E6%BA%90-%E5%85%AC%E5%BC%80%E5%85%AC%E4%BC%97%E5%8F%B7%E6%8E%A8%E6%96%87-4285F4?style=flat-square" alt="公众号采集"/>
</p>

<p align="center">
  <a href="https://github.com/ciqiongovo/aicampus/releases">下载</a> ·
  <a href="#-快速上手">快速上手</a> ·
  <a href="#-核心能力">核心能力</a> ·
  <a href="#-采集逻辑与边界">采集边界</a> ·
  <a href="#-抽取字段说明">抽取字段</a> ·
  <a href="#-项目结构">项目结构</a> ·
  <a href="#-本地开发">开发构建</a> ·
  <a href="#-配套文档">配套文档</a>
</p>

---

## 🖼️ 界面预览
<div align="center">
  <table width="100%">
    <tr>
      <td width="50%" align="center">
        <img src="docs/assets/dopamine-light-public-account.png" width="420"/><br/>
        <sub>多巴胺主题 · 日间｜公众号对标采集页</sub>
      </td>
      <td width="50%" align="center">
        <img src="docs/assets/classic-light-resource.png" width="420"/><br/>
        <sub>经典主题 · 日间｜资料管理工作台</sub>
      </td>
    </tr>
    <tr>
      <td width="50%" align="center">
        <img src="docs/assets/dopamine-dark-chat.png" width="420"/><br/>
        <sub>多巴胺主题 · 夜间｜JARVIS对话主页</sub>
      </td>
      <td width="50%" align="center">
        <img src="docs/assets/classic-dark-setting-manual.png" width="420"/><br/>
        <sub>经典主题 · 夜间｜设置-用户手册</sub>
      </td>
    </tr>
  </table>
</div>

---

## 🗞️ 项目简介
**知枢 · 高校活动对标**
面向高校团委、学生会的对标调研工具。你只需要一句话提问，就能跨学校检索学生活动，自动解析推文信息、聚合对比，产出附带原文链接、可直接交付的对标简报。

内置对话助手 **JARVIS**，支持自然语言查询对标库：
> “这周有哪些学校在办迎新晚会？”

公众号素材、邮件消息统一归集在「消息来源」；日程、待办、资料收纳在「工作台」。本校默认配置为上海科技大学，可在设置中随时切换。

## ✨ 快速上手
✅ **免安装便携版（推荐）**
前往 [Releases](https://github.com/ciqiongovo/aicampus/releases)，下载最新 `ZhiShu-xxx.exe`，双击直接运行。

- 无需安装、不用配置 Node、**离线可用**
- 首次启动自带示例数据集：13 所高校 / 39 场活动，开箱即可体验问答
- 用户数据持久化至 `%APPDATA%\ZhiShu`，不会篡改本机其他文件

> Windows 首次打开会触发 Defender 保护提示：点击「更多信息」→「仍要运行」（未购买代码签名证书）

📄 **只想预览报告，不装软件**
直接打开仓库内示例报告：[`output/知枢-对标报告-示例.html`](output/知枢-对标报告-示例.html)，`Ctrl+P` 一键导出 PDF。

🔧 **自动构建流水线**
代码提交至 `main` 分支后，构建工作流将自动打包 Windows 便携程序并更新 Release；也可在 Actions 手动触发构建。

本地打包（Node 22）
```bash
cd app
npm install
npm run dist:portable
