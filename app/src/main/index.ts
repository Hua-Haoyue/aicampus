import { app, BrowserWindow, dialog, session, shell } from 'electron'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from './db'
import { migrateAccountSecrets } from './db/dao/accountsDao'
import { registerIpc } from './ipc'
import { SyncManager } from './services/mail/syncManager'
import { AnalysisPipeline } from './services/ai/pipeline'
import { SettingsStore } from './store/settings'
import { createTray } from './tray'
import { createConfirmedExternalOpener } from './services/externalLinkSafety'
import { registerExternalOpener } from './services/externalOpen'
import { disposeFetcher } from './services/benchmark/fetcher'
import { MP_PARTITION } from './services/benchmark/mpadmin'
import { APP_ID, APP_NAME, prepareUserData } from './brand'
import type { Tray } from 'electron'

const isDev = !app.isPackaged
let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false

// 必须早于任何 getPath('userData')：把目录钉到 ZhiShu，并把旧 InfoAgent 的库搬过来。
// 放在模块顶层而不是 whenReady 里，是因为启动日志本身就要往 userData 写，
// 晚一步就会在旧目录留下一份空日志，看起来像又新建了一个用户。
const userData = prepareUserData()

// 启动留痕：写入 <用户数据目录>\startup.log，双击无反应时可据此定位停在哪一步
const startedAt = Date.now()
let logTargets: string[] | null = null

/** 启动日志落盘位置：优先用户数据目录（与数据库同处），再兜底系统临时目录 */
function resolveLogTargets(): string[] {
  const targets: string[] = []
  try {
    targets.push(join(app.getPath('userData'), 'startup.log'))
  } catch {
    // userData 不可用（极早期）时跳过
  }
  try {
    targets.push(join(tmpdir(), 'zhishu-startup.log'))
  } catch {
    // tmpdir 不可用时跳过
  }
  return targets
}

function startupLog(message: string): void {
  const line = `${new Date().toISOString()} +${Date.now() - startedAt}ms [pid ${process.pid}] ${message}\n`
  logTargets ??= resolveLogTargets()
  console.log(line.trimEnd())
  for (const target of logTargets) {
    try {
      appendFileSync(target, line)
    } catch {
      // 单个目标写不进去不影响另一个
    }
  }
}

/** 窗口是否已经显示过：显示前的异常才值得弹框打断用户 */
let windowShown = false
let fatalDialogShown = false

/** 界面崩溃后的自动重载计数：一分钟内超过两次就不再重试，防止无限闪屏 */
let renderCrashCount = 0
let lastRenderCrashAt = 0

/** 致命错误：先留痕，再弹系统错误框，避免「双击后什么都没发生」 */
function startupFail(title: string, error: unknown): void {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  startupLog(`FATAL ${title}: ${detail}`)
  if (fatalDialogShown) return
  fatalDialogShown = true
  try {
    dialog.showErrorBox(title, detail.slice(0, 2000))
  } catch {
    // 连对话框都弹不出来时只能依赖日志
  }
}

process.on('uncaughtException', (error) => {
  startupFail(`${APP_NAME} 运行出错`, error)
})

process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
  startupLog(`UNHANDLED_REJECTION ${detail}`)
  // 窗口还没出来就失败 = 用户只会看到「双击没反应」，这时必须告诉他是怎么回事
  if (!windowShown) startupFail(`${APP_NAME} 启动失败`, reason)
})

startupLog(
  `启动 version=${app.getVersion()} packaged=${app.isPackaged} execPath=${process.execPath} ` +
    `appPath=${app.getAppPath()} resourcesPath=${process.resourcesPath}`
)

/** 外链确认对话框：显示完整 URL 与主机名，默认聚焦「取消」；关闭窗口同样视为取消 */
function confirmExternalOpen(url: string): Promise<boolean> {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
  const detail = parent ? url : `来自 ${new URL(url).hostname} 的链接：${url}`
  return dialog
    .showMessageBox(parent as BrowserWindow, {
      type: 'question',
      buttons: ['取消', '在浏览器中打开'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: '打开外部链接',
      message: '要在系统浏览器中打开这个链接吗？',
      detail
    })
    .then(({ response }) => response === 1)
}

/** 全应用唯一外链通道：仅 http/https 且通过安全归一化才可打开；重复点击不会堆叠对话框 */
const openExternalLink = createConfirmedExternalOpener({
  confirm: async (url) => confirmExternalOpen(url),
  open: async (url) => {
    await shell.openExternal(url)
  }
})

// 供 IPC（如账号设置的授权帮助链接）复用同一确认式外链通道
registerExternalOpener(openExternalLink)

const gotLock = app.requestSingleInstanceLock()
startupLog(`requestSingleInstanceLock -> ${gotLock} userData=${(() => { try { return app.getPath('userData') } catch { return '<unavailable>' } })()}`)

if (!gotLock) {
  // 正常情况：已有实例在运行，second-instance 会把窗口唤出，这里只留痕
  startupLog('未取得单实例锁，结束本次启动')
  app.quit()
} else {
  app.on('second-instance', () => {
    startupLog('收到第二次启动请求：把已有窗口提到前台')
    showWindow()
  })

  /**
   * 把主窗口拎到最前面。
   *
   * 只写 show() + focus() 是不够的：Windows 有「前台锁」，一个不是由鼠标直接
   * 激活的进程调用 SetForegroundWindow，系统会直接无视，只在任务栏闪一下。
   * 于是用户双击桌面图标，日志里明明记着「收到第二次启动请求」，屏幕却纹丝不动，
   * 看上去就是「打不开」。
   *
   * 短暂置顶再撤销，是绕过前台锁最稳的办法：置顶不需要前台权限，
   * 窗口真的会跳到最上层；800 毫秒后自动取消，用户不会发现它被置顶过。
   */
  function showWindow(): void {
    // 首个实例还在启动流程里（app 未 ready 就收到 second-instance）：
    // 这时候 new BrowserWindow 会抛异常，而它自己马上就会显示窗口，什么也不用做。
    if (!app.isReady()) return
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    if (!mainWindow.isVisible()) mainWindow.show()
    mainWindow.setAlwaysOnTop(true)
    mainWindow.show()
    mainWindow.focus()
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false)
    }, 800)
  }

  function quitApp(): void {
    isQuitting = true
    app.quit()
  }

  function createWindow(): void {
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 800,
      minWidth: 760,
      minHeight: 600,
      show: false,
      // 与面板底色一致，Windows 合成器在首帧前露出的窗口底色不再是一块纯白。
      backgroundColor: '#f7f6f3',
      autoHideMenuBar: true,
      title: APP_NAME,
      icon: app.isPackaged
        ? join(process.resourcesPath, 'resources/icon.ico')
        : join(app.getAppPath(), 'resources/icon.ico'),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })

    mainWindow.on('ready-to-show', () => {
      startupLog('窗口 ready-to-show，显示主窗口')
      windowShown = true
      mainWindow?.show()
    })
    mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
      startupLog(`渲染进程加载失败 code=${code} desc=${desc} url=${url}`)
      mainWindow?.show()
    })
    mainWindow.webContents.on('render-process-gone', (_e, details) => {
      startupLog(`渲染进程退出 reason=${details.reason} exitCode=${details.exitCode}`)
      /*
       * 渲染进程挂掉时窗口会停在最后画过的那一帧，接着变成一片白——用户看到的是
       * 「软件没反应」，只能强杀重开。这里替用户重载一次。
       * 但必须防循环：如果重载后又立刻崩，就会变成永远在闪的白窗口，
       * 那比直接停住更糟。一分钟内超过两次就停下来，把话说清楚。
       */
      if (isQuitting || details.reason === 'clean-exit') return
      const now = Date.now()
      if (now - lastRenderCrashAt > 60_000) renderCrashCount = 0
      lastRenderCrashAt = now
      renderCrashCount += 1
      if (renderCrashCount > 2) {
        startupLog('警告：界面反复崩溃，已停止自动重载')
        dialog.showErrorBox(
          `${APP_NAME} 界面反复出错`,
          '界面连续崩溃了三次，已停止自动重载，以免一直闪屏。\n\n请关闭后重新打开；如果每次都这样，请把 %APPDATA%\\ZhiShu 下的日志发给开发者。'
        )
        return
      }
      setTimeout(() => {
        if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
          startupLog(`自动重载界面（第 ${renderCrashCount} 次）`)
          mainWindow.reload()
        }
      }, 600)
    })
    // 兜底：10 秒内没等到 ready-to-show 也把窗口显示出来，避免进程活着却一片空白
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        startupLog('警告：10 秒内未触发 ready-to-show，强制显示窗口')
        windowShown = true
        mainWindow.show()
      }
    }, 10000)
    mainWindow.on('close', (event) => {
      if (!isQuitting && tray) {
        event.preventDefault()
        mainWindow?.hide()
      }
    })
    // 外链一律先确认再交给系统浏览器；未通过安全归一化的地址（file:// 等）直接拒绝
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      void openExternalLink(url)
      return { action: 'deny' }
    })
    mainWindow.webContents.on('will-navigate', (event, url) => {
      const devUrl = process.env['ELECTRON_RENDERER_URL']
      if (isDev && devUrl && url.startsWith(devUrl)) return // 放行开发服务器自身的刷新
      event.preventDefault()
      void openExternalLink(url)
    })

    if (isDev && process.env['ELECTRON_RENDERER_URL']) {
      mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
    }
  }

  app.whenReady().then(() => {
    startupLog('app ready')
    app.setAppUserModelId(APP_ID)
    const dbPath = userData.dbPath
    startupLog(
      `打开数据库 ${dbPath}${userData.migrated ? '（已从旧版 InfoAgent 目录搬入）' : ''}${userData.seeded ? '（首次启动，已载入随包示例数据）' : ''}`
    )
    const db = openDatabase(dbPath)
    startupLog('数据库就绪，迁移账号密文')
    try {
      migrateAccountSecrets(db)
    } catch (error) {
      // 密文解不开不应该阻断启动：留痕后继续，用户可重填账号密码
      startupLog(`migrateAccountSecrets 失败：${(error as Error).message}`)
    }
    const settingsStore = new SettingsStore(db)
    const syncManager = new SyncManager(db)
    const pipeline = new AnalysisPipeline(db, settingsStore)
    registerIpc(settingsStore, db, syncManager, pipeline)
    startupLog('IPC 注册完成')

    // P6 自启：启动时按保存的设置同步 Windows 登录项（仅打包版；开发模式不写注册表）
    void settingsStore
      .get()
      .then((s) => {
        if (app.isPackaged) {
          app.setLoginItemSettings({ openAtLogin: s.autoLaunch })
        }
      })
      .catch((error: unknown) => startupLog(`读取设置失败（不影响启动）：${(error as Error).message}`))

    // 生产环境收紧 CSP；开发环境放行 dev-server（HMR 需要 ws）
    if (!isDev) {
      app.on('web-contents-created', (_event, contents) => {
        /*
         * 只给「我们自己那个窗口」套 CSP。
         *
         * 这段 CSP 的用途是防注入，前提是被保护的页面是我们自己的 file:// 界面，
         * 它只加载本地资源。而 webRequest.onHeadersReceived 是**挂在 session 上**的，
         * 一个 session 只能挂一个监听：一旦某个外部站点分了 session 却漏掉排除，
         * 那套 `default-src 'self'; script-src 'self'` 就会把对方页面的每一个
         * <script src="https://res.wx.qq.com/..."> 全部拦掉——页面渲染成一整片白，
         * 而 HTML 里一个字的错误都不会有。
         *
         * 微信公众平台登录页就是这么白的：它登录时要跳到
         * open.weixin.qq.com/cgi-bin/mpqrconnect，直接被 CSP 判成 ERR_BLOCKED_BY_CSP，
         * 窗口里半点内容都不剩。当初只排除了知乎的分区，扫码导出那条路因此从来没有
         * 真正打开过。
         *
         * 所以判断反过来写：只有默认分区（主窗口自己）才套，任何独立 partition 都不套。
         * 以后再加外部站点窗口，不会再踩同一个坑。
         */
        if (contents.session !== session.defaultSession) return
        contents.session.webRequest.onHeadersReceived((details, callback) => {
          callback({
            responseHeaders: {
              ...details.responseHeaders,
              'Content-Security-Policy': [
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; " +
                "font-src 'self' data:; media-src 'self' data: https:; connect-src 'self'; frame-src 'self' about:; " +
                "object-src 'none'; form-action 'none'"
              ]
            }
          })
        })
      })
    }

    createWindow()
    startupLog('主窗口已创建')

    // 启动补扫：有凭据的账号串行增量同步（失败不阻塞启动）；同步落库后消费 pending 分析
    void syncManager
      .syncAll()
      .then(() => void pipeline.analyzePending())
      .catch((error: unknown) => startupLog(`启动补扫失败（不影响启动）：${(error as Error).message}`))

    try {
      tray = createTray({ showWindow, quit: quitApp })
      startupLog('托盘已创建')
    } catch (error) {
      console.warn('[tray] 托盘创建失败：', error)
      startupLog(`托盘创建失败：${(error as Error).message}`)
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else showWindow()
    })
  })

  // 托盘常驻：窗口全部关闭不退出；无托盘时恢复默认退出行为
  app.on('window-all-closed', () => {
    if (!tray) app.quit()
  })

  // 采集用的两个隐藏窗口要主动收掉。它们是真实的 Chromium 窗口，
  // 留着会拖住进程退出——用户点了退出、任务管理器里还剩几个进程，很吓人
  app.on('before-quit', () => {
    try {
      disposeFetcher()
    } catch {
      /* 已经在退出了，收不掉也不该拦住 */
    }
    /*
     * 扫码拿到的登录态在 cookie 里，而 Chromium 是攒一批才写盘的。
     * 用户扫完码直接把软件关掉，进程一退，刚拿到的 cookie 就跟着没了，
     * 下次打开又要扫码——「明明扫过」有一半是这么来的。
     * 这里主动冲一次盘；不等它写完，退出不能被这个卡住。
     */
    try {
      void session.fromPartition(MP_PARTITION).cookies.flushStore()
    } catch {
      /* 分区还没建过，没有可冲的东西 */
    }
  })
}
