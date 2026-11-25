/**
 * 单篇公众号文章的渲染抓取（Electron 后端）。
 *
 * 为什么不用 fetch：公众号文章页是个 JS 外壳，直接请求拿到的是几 MB 脚本，
 * 正文由前端注入。必须真的渲染一次才能读到内容。
 *
 * 为什么默认用 Electron 的隐藏窗口：它自己就是 Chromium，开一个窗口成本最低，
 * 用户也不用额外装东西。缺点是应用没起来就用不了——那种场景走 render-edge.ts。
 *
 * 一个踩过的坑：UA 里带 "Electron" 时页面会走不同的分支，取到的 DOM 结构与
 * 正常浏览器不一致，正文选择器可能全部落空。所以这里固定伪装成普通 Chrome。
 *
 * 另一个更贵的坑（v1.0.9 修）：原来一篇新建一个 BrowserWindow、用完立刻 destroy。
 * 在批量采集里这是纯浪费——建一个 Chromium 渲染进程要几百毫秒，销毁后还要等回收，
 * 这些时间和「这篇文章讲了什么」毫无关系。现在改成两个窗口轮转复用，只换地址。
 * 顺带一个好处：cookie 与站点数据是攒着的，连续采同一个号时更像同一个访客。
 */

import { BrowserWindow } from 'electron'
import { parsePublishTime } from '../../../shared/benchmark'
import { judgePage, PAGE_EXTRACT_SCRIPT, type FetchOutcome, type RawPage } from './page'
import { parseArticleHtml, renderHtml } from './render-edge'

export type { FetchOutcome, FetchStatus } from './page'

/** 与当前 Electron 内置 Chromium 大版本对齐的普通桌面 Chrome UA */
const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36'

/**
 * 渲染后端。
 *
 * - auto：先试 Electron 窗口，起不来（比如不在主进程、或窗口创建失败）就退到外部浏览器
 * - electron：只用隐藏窗口
 * - edge：只用外部浏览器，便于在命令行或测试里跑
 */
export type FetchBackend = 'auto' | 'electron' | 'edge'

export interface FetchOptions {
  /** 单篇超时。公众号页常见 2-4 秒渲染完，10 秒足够；慢网留 15 秒 */
  timeoutMs?: number
  backend?: FetchBackend
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 窗口池。
 *
 * 两个窗口是权衡后的数字：一个窗口意味着采集必须串行，两个能刚好盖住
 * 「这个在等网络、那个在解析」的空档；再多就变成同时打微信七八个请求，
 * 那是主动去撞验证码。
 */
const POOL_SIZE = 2
const windows: (BrowserWindow | null)[] = Array.from({ length: POOL_SIZE }, () => null)
const locks: Promise<void>[] = Array.from({ length: POOL_SIZE }, () => Promise.resolve())
let cursor = 0

function destroySlot(idx: number): void {
  const win = windows[idx]
  windows[idx] = null
  try {
    if (win && !win.isDestroyed()) win.destroy()
  } catch {
    /* 已经没了就算了 */
  }
}

function ensureWindow(idx: number): BrowserWindow | null {
  const existing = windows[idx]
  if (existing && !existing.isDestroyed()) return existing
  try {
    const win = new BrowserWindow({
      show: false,
      width: 1024,
      height: 768,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // 只取文字，不加载图片，省一半流量与时间
        images: false,
        backgroundThrottling: false
      }
    })
    win.webContents.setUserAgent(CHROME_UA)
    // 渲染进程崩了就把这个槽位作废，下次重建；不在这里自动重建，
    // 因为崩的瞬间还在等结果的调用已经失败了，重建了也没人接
    win.webContents.on('render-process-gone', () => destroySlot(idx))
    windows[idx] = win
    return win
  } catch {
    return null
  }
}

/**
 * 借一个窗口干活。
 *
 * 两个调用同时进来会分到不同槽位；第三个排队等，而不是拒绝——
 * 采集是一批一批来的，等待比抛错合理。
 */
async function withSlot<T>(fn: (win: BrowserWindow) => Promise<T>): Promise<T | null> {
  const idx = cursor++ % POOL_SIZE
  let release: () => void = () => {}
  const prev = locks[idx]
  locks[idx] = new Promise<void>((r) => (release = r))
  await prev
  try {
    const win = ensureWindow(idx)
    if (!win) return null
    return await fn(win)
  } finally {
    release()
  }
}

/**
 * 一个窗口只做「导航 + 取文字」。
 *
 * 不再固定等 400ms：公众号正文是服务端渲染的，did-finish-load 时就已经在 DOM 里
 * （这条在 v1.0.7 验证合集标签时实测过）。所以先立刻取一次，取不到才补等。
 * 固定等待的代价是每篇白等 0.4 秒——一千篇就是七分钟。
 */
async function renderOnce(win: BrowserWindow, url: string, timeoutMs: number): Promise<RawPage | null> {
  const loaded = win.loadURL(url).catch((error: unknown) => {
    // 页面内部跳转会抛 ERR_ABORTED（-3），那不是失败，后续照样能取到 DOM
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('ERR_ABORTED')) return
    throw error
  })

  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
  })

  try {
    await Promise.race([loaded, timeout])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }

  const grab = async (): Promise<RawPage | null> => {
    try {
      return (await win.webContents.executeJavaScript(PAGE_EXTRACT_SCRIPT, true)) as RawPage
    } catch {
      return null
    }
  }

  const first = await grab()
  if (first && (first.body || first.plain)) return first

  // 少数页面正文由脚本异步注入，加载完成时还空着。补一次就够——
  // 两次都空的多半是纯图推送或已删除，再等也是空
  await sleep(500)
  return grab()
}

async function renderWithElectron(url: string, timeoutMs: number): Promise<RawPage | null> {
  const page = await withSlot((win) => renderOnce(win, url, timeoutMs))
  if (page && !page.plain && !page.body) return null
  return page
}

/**
 * 抓一篇。任何情况下都 resolve，不抛异常——抓取失败是常态（原文删除、网络抖动），
 * 调用方只需要看 status，不必写 try/catch。
 */
export async function fetchArticle(url: string, options: FetchOptions = {}): Promise<FetchOutcome> {
  const timeoutMs = options.timeoutMs ?? 15000
  const backend = options.backend ?? 'auto'
  const started = Date.now()
  const finish = (outcome: FetchOutcome): FetchOutcome => ({
    ...outcome,
    elapsedMs: Date.now() - started
  })

  let page: RawPage | null = null

  if (backend !== 'edge') {
    page = await renderWithElectron(url, timeoutMs)
  }

  if (!page && backend !== 'electron') {
    const html = await renderHtml(url, Math.max(timeoutMs, 40000))
    if (html) page = parseArticleHtml(html)
  }

  if (!page) {
    return finish({ status: 'unreachable', title: '', author: '', publishedAt: null, body: '', error: '页面未渲染出来' })
  }

  return finish(judgePage(page, parsePublishTime))
}

/** 应用退出时把窗口收掉，别让 Chromium 子进程拖着进程不退出 */
export function disposeFetcher(): void {
  for (let i = 0; i < POOL_SIZE; i++) destroySlot(i)
}
