/**
 * 用「公众号后台身份」批量导出文章列表。
 *
 * 为什么需要这条路：
 * 免登录能拿到文章列表的接口已经全部失效（profile_ext 返回 no session、
 * homepage 参数错误、搜狗/百度/360 对公众号收录归零）。实测下来，
 * 唯一能列出「某个号发过的全部文章」的入口，是公众号后台发文时的
 * 「超链接 → 选择其他公众号」——那是官方功能，登录自己的号就能搜任意号。
 *
 * 为什么要在窗口里发请求，而不是自己拼 cookie：
 * 后台接口认 token、cookie、Referer 三样东西，缺一样就回 -6 / 200002。
 * 让请求直接发在「已经登录的那个窗口」里，同源、自动带 cookie、自动带 Referer，
 * 和用户用鼠标点出来的请求没有任何区别，也不需要我们自己维护 cookie 的生命周期。
 *
 * 代价：需要用户扫一次码。但这是在**我们这里**扫码——采完的数据随安装包发出去，
 * 客户那边依然是打开即用，不需要任何账号。
 */

import { BrowserWindow, app, session } from 'electron'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { articleUrlKey } from '../../../shared/benchmark'
import { pickAccount, type MpAccountHit } from './pickAccount'

export { pickAccount }
export type { MpAccountHit }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 和 startuplog 同一个文件，方便一次看全 */
export function mpLog(message: string): void {
  const line = `${new Date().toISOString()} [mpadmin] ${message}\n`
  console.log(line.trimEnd())
  try {
    appendFileSync(join(app.getPath('userData'), 'startup.log'), line)
  } catch {
    /* 日志写不进去不能挡住登录 */
  }
}

/**
 * 从登录后的窗口里把后台 token 找出来。
 *
 * 以前只认地址栏里的 `?token=1234567890`。可新版后台进首页之后会把地址栏里
 * 那一段抹掉（history.replaceState），token 只留在页面变量里——于是扫码明明
 * 成功了，软件还在原地等，窗口一直挂着，用户看到的是「扫上了但没反应」。
 *
 * 所以依次往三处找：地址栏 → 页面变量 → 页面 HTML。只要有一处能拿到就用。
 * 找不到就返回空，让调用方继续等。
 */
/** 上次记现场的时刻。等 token 时每 10 秒留一条就够，多了反而看不清 */
let lastDiagAt = 0

/** token 是从哪儿翻出来的。排错时这一句比 token 本身有用 */
let lastTokenSource = ''

async function readToken(win: BrowserWindow, skipUrl = false): Promise<string> {
  if (win.isDestroyed()) return ''
  const url = win.webContents.getURL()
  const fromUrl = skipUrl ? null : /[?&]token=(\d{4,})/.exec(url)
  if (fromUrl) {
    lastTokenSource = '地址栏'
    return fromUrl[1]
  }
  // 还没进后台（还在扫码页、验证页）就别往页面里翻了，没有意义
  if (!/mp\.weixin\.qq\.com\/cgi-bin\//.test(url)) return ''
  try {
    const raw = await win.webContents.executeJavaScript(
      `(function(){
        try{
          if(window.wx&&wx.commonData){
            var a=wx.commonData.tk||wx.commonData.token
            if(a) return JSON.stringify({t:String(a),s:'wx.commonData'})
          }
        }catch(e){}
        try{
          var m=document.cookie.match(/(?:^|;\\s*)token=(\\d{4,})/)
          if(m) return JSON.stringify({t:m[1],s:'cookie'})
        }catch(e){}
        try{
          var html=document.documentElement.outerHTML.slice(0,300000)
          var k=/[?&]token=(\\d{8,})/.exec(html)
          if(k) return JSON.stringify({t:k[1],s:'页面链接'})
          var k2=/["']token["']\\s*:\\s*["']?(\\d{8,})/.exec(html)
          if(k2) return JSON.stringify({t:k2[1],s:'页面脚本'})
        }catch(e){}
        return ''
      })()`,
      true
    )
    if (raw) {
      const parsed = JSON.parse(String(raw)) as { t?: string; s?: string }
      if (parsed.t) {
        lastTokenSource = parsed.s ?? '页面'
        return parsed.t.trim()
      }
    }
  } catch {
    /* 页面正在导航，下一轮再看 */
  }

  // 进了后台却找不到 token：把现场记下来，否则「扫上了没反应」永远只能靠猜
  if (Date.now() - lastDiagAt > 10_000) {
    lastDiagAt = Date.now()
    try {
      const diag = await win.webContents.executeJavaScript(
        `(function(){
          try{
            return JSON.stringify({
              href: location.href.slice(0,180),
              title: document.title,
              wx: !!window.wx,
              tk: !!(window.wx&&wx.commonData&&wx.commonData.tk),
              cookieToken: /(?:^|;\\s*)token=(\\d{4,})/.test(document.cookie),
              htmlToken: /[?&]token=\\d{8,}/.test(document.documentElement.outerHTML.slice(0,300000)),
              size: document.documentElement.outerHTML.length
            })
          }catch(e){ return 'diag failed: '+e }
        })()`,
        true
      )
      mpLog(`进了后台但还没 token：${diag}`)
    } catch {
      /* 页面正在导航，下一轮再看 */
    }
  }
  return ''
}

/** 后台登录态是 4 天。用持久 partition 存着，中途重启应用不用重扫 */
export const MP_PARTITION = 'persist:mpadmin'
const PARTITION = MP_PARTITION

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36'

/** 后台的频率限制码。撞上就得退避，硬顶只会把登录态一起搞废 */
const RET_FREQ = 200013

/**
 * 限流时给用户看的话。
 *
 * 单独提成常量，是因为前端要靠它把「登录成功但不能跑」和普通登录成功区分开：
 * 只回 ok:true，界面会立刻去导出，白白撞一次限流。
 */
const MP_LIMIT_TIP =
  '微信把「列别人文章」这个接口对这个号关着（ret=200013 freq control）。' +
  '换了新 token、隔 20 秒再试，回来的还是同一句——今天到现在一共只发了三次请求，' +
  '不可能是我们调得太密。所以更像是这个号本身没有这条权限。' +
  '先自己验一下：浏览器登这个号进后台，新建图文 →「超链接」→「选择其他公众号」→ 搜「人民日报」。' +
  '能列出文章就是接口的问题，回来找我；列不出就得换号——换一个平时真在发文、能过这一关的（学校官方号、院系号、学生会号都行）。'
const AUTH_RET = new Set([-6, 200002, 200003])

export class MpAuthError extends Error {
  constructor(message = '登录已过期，请重新扫码') {
    super(message)
    this.name = 'MpAuthError'
  }
}

/**
 * 单个接口被拒，但登录态还好着。
 *
 * 搜号（searchbiz）和列文章（appmsg）是两条权限。实测遇到过一种情况：
 * 搜号连回两次 0，紧接着 appmsg 回 -6——如果一律当成「登录过期」，
 * 75 个号在第 2 个就整轮停，而人刚扫完码 4 秒。这种必须区分开：
 * 前者要重扫，后者只要跳过这个号/这个接口。
 */
export class MpApiDenied extends Error {
  readonly ret: number
  constructor(ret: number, detail: string) {
    super(detail)
    this.name = 'MpApiDenied'
    this.ret = ret
  }
}

export interface MpLoginResult {
  ok: boolean
  message: string
  /** 登录是成功的，但后台在限流，这会儿跑不了。界面据此别急着去导出 */
  limited?: boolean
}

export interface MpArticleRow {
  url: string
  urlKey: string
  title: string
  publishedAt: string | null
  /** 归属学校，导出时按源所属学校填 */
  school: string
  /** 公众号名，用来建源 */
  account: string
}

export interface MpExportProgress {
  stage: 'login' | 'search' | 'list' | 'done'
  current: number
  total: number
  account: string
  note: string
}

export interface MpExportResult {
  accounts: number
  searched: number
  articles: number
  failed: number
  message: string
}

function fmtTime(sec: number): string {
  if (!sec || !Number.isFinite(sec)) return ''
  const d = new Date(sec * 1000)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export class MpAdmin {
  private win: BrowserWindow | null = null
  private token = ''
  /** 连续撞限流的次数，用来决定退避多久 */
  private throttled = 0
  /**
   * 后台最近一次回的 err_msg 原文。
   *
   * 后台的报错是中文短语（「未注册」「freq control」「invalid session」），比我们自己
   * 编的「搜不到这个号」准得多。以前这个字段被直接丢掉，结果登录失效、没权限、
   * 号名不对，三种完全不同的原因在界面上长成同一句话，只能靠猜。
   */
  private lastError = ''

  /** 正在试着复活上次的登录态，避免连点两次开两个窗口 */
  private resuming: Promise<boolean> | null = null

  /** 上次复活失败的时刻。五分钟内不再重试，免得每次点按钮都卡十几秒 */
  private resumeFailedAt = 0

  get logged(): boolean {
    return !!this.token && !!this.win && !this.win.isDestroyed()
  }

  /**
   * 上次扫的码还算不算数。
   *
   * partition 是 persist 的，cookie 确实落盘了，可 token 只活在内存里：
   * 重启应用之后 `logged` 就是 false。用户明明扫过，点导出却又被要求扫一遍，
   * 而他并不知道「关掉那个窗口」就等于退出登录。
   *
   * 这里拿那份 cookie 去敲一次后台首页：还认就顺着跳转里的 token 复活；
   * 不认就安静退出去，让上面照常弹二维码。
   */
  async resume(): Promise<boolean> {
    if (this.logged) return true
    if (this.resuming) return this.resuming
    this.resuming = this.doResume()
    try {
      return await this.resuming
    } finally {
      this.resuming = null
    }
  }

  /** 界面上问「登录了没有」时用这个，别用 getter——getter 只看得见这一次进程里的状态 */
  async isLogged(): Promise<boolean> {
    if (this.logged) return true
    return this.resume().catch(() => false)
  }

  /**
   * 把登录 cookie 立刻落盘。
   *
   * Chromium 是攒一批才写 Cookie 数据库的。进程一被强杀、或者用户直接在
   * 任务管理器里结束，刚拿到的那份登录态就跟着没了——第二天打开又要扫码，
   * 而人已经扫过三次了，只会觉得这软件坏的。
   * 所以在登录成功、自检通过之后立刻按一次，不把这件事押在退出流程上。
   */
  private async persistLogin(): Promise<void> {
    try {
      await session.fromPartition(PARTITION).cookies.flushStore()
      mpLog('登录 cookie 已落盘')
    } catch (error) {
      mpLog(`登录 cookie 落盘失败：${(error as Error).message.slice(0, 80)}`)
    }
  }

  private async doResume(): Promise<boolean> {
    // 五分钟内试过没成，就别再试了。每次打开界面都去敲一遍微信，
    // 用户等的是十几秒的空白，而结论几乎不会变。
    if (Date.now() - this.resumeFailedAt < 5 * 60_000) return false

    // 先看有没有登录 cookie 再决定要不要发请求。没有的话这趟必然白跑，
    // 而每次打开界面都去敲一下微信，既慢又没必要。
    try {
      const list = await session.fromPartition(PARTITION).cookies.get({ domain: '.qq.com' })
      const has = list.some((c) => c.name === 'slave_sid' || c.name === 'bizuin')
      if (!has) {
        mpLog('磁盘上没有登录 cookie，只能扫码')
        this.resumeFailedAt = Date.now()
        return false
      }
    } catch {
      mpLog('读 cookie 出错，按未登录处理')
      this.resumeFailedAt = Date.now()
      return false
    }

    const win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 760,
      webPreferences: {
        partition: PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true
      }
    })
    win.webContents.setUserAgent(UA)

    let token = ''
    const grab = async (): Promise<void> => {
      if (win.isDestroyed()) return
      const t = await readToken(win)
      if (t) token = t
    }
    win.webContents.on('did-navigate', () => void grab())
    win.webContents.on('did-redirect-navigation', () => void grab())
    win.webContents.on('did-finish-load', () => void grab())

    try {
      await Promise.race([
        win.loadURL('https://mp.weixin.qq.com/cgi-bin/home').catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 15_000))
      ])
      // 跳转有时在 load 之后才落地，再给几秒
      for (let i = 0; i < 12 && !token && !win.isDestroyed(); i += 1) {
        await grab()
        if (token) break
        await sleep(500)
      }
    } catch {
      /* 网络不通就当没登录 */
    }

    if (!token) {
      const where = win.isDestroyed() ? '(窗口已关)' : win.webContents.getURL().slice(0, 200)
      mpLog(`复用上次登录失败，停在：${where}`)
      if (!win.isDestroyed()) win.destroy()
      this.resumeFailedAt = Date.now()
      return false
    }
    mpLog(`复用上次登录成功（token 来自${lastTokenSource}）`)

    this.win = win
    this.token = token
    // 换了新登录态，上一次「会话已死」的结论作废
    this.aliveCheckedAt = 0
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null
        this.token = ''
      }
    })
    return true
  }

  /**
   * 打开登录窗口，等用户扫码。
   *
   * 判定登录成功的方式是看地址栏里有没有 token —— 扫码后后台会跳到
   * /cgi-bin/home?t=home/index&token=1234567890。这个 token 之后每次请求都要带。
   */
  async openLogin(
    parent: BrowserWindow | null,
    onProgress?: (p: MpExportProgress) => void
  ): Promise<MpLoginResult> {
    if (this.logged) return { ok: true, message: '已登录' }
    /*
     * 上次扫过就别再让人扫一遍。这一步在 4 天内几乎总是成功，
     * 用户看到的是「点了导出，直接开始跑」，而不是又跳出一个二维码。
     */
    if (await this.resume()) {
      onProgress?.({ stage: 'login', current: 1, total: 1, account: '', note: '沿用上次的登录' })
      return { ok: true, message: '沿用上次的登录，不用再扫' }
    }

    const win = new BrowserWindow({
      width: 780,
      height: 900,
      parent: parent ?? undefined,
      modal: false,
      title: '扫码登录公众号（只需一次，用于批量导出文章列表）',
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        // 登录页要能正常跑脚本；但不需要给它任何 Node 能力
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true
      }
    })
    win.webContents.setUserAgent(UA)
    /** 登录成功后要还原缩放，靠它区分「还在扫码页」和「已经进后台」 */
    let loggedIn = false
    /*
     * 登录页是按 1000px 宽排的固定版式，塞进 660 的窗口就会出现横向滚动条，
     * 二维码被挤到右边、还得拖着看。缩放到 0.66 正好把整页装进去，
     * 二维码还有 300px 上下，扫得动。
     *
     * 每次加载完成都设一遍：页面自己会改 zoom，只在创建时设一次会被冲掉。
     */
    const applyZoom = (): void => {
      if (loggedIn || win.isDestroyed()) return
      // 本地占位页不需要缩，缩了反而像字号错了
      if (win.webContents.getURL().startsWith('data:')) return
      try {
        win.webContents.setZoomFactor(0.66)
      } catch {
        /* 页面正在导航时设 zoom 可能失败，下一次 did-finish-load 会补上 */
      }
    }
    applyZoom()
    win.webContents.on('did-finish-load', applyZoom)
    /*
     * 登录页的右侧大图是 1279px 宽的死版式，缩到 0.66 之后还会多出一点横向溢出，
     * 底下就挂一条横向滚动条，看着像没装好。内容本来都看得见，把溢出裁掉即可。
     */
    win.webContents.on('did-finish-load', () => {
      void win.webContents
        .insertCSS('html,body{overflow-x:hidden !important}')
        .catch(() => undefined)
    })
    this.win = win
    win.on('closed', () => {
      if (this.win === win) this.win = null
    })

    await this.showOpening(win)
    await this.loadLoginPage(win)
    this.injectHint(win)

    const deadline = Date.now() + 5 * 60_000
    let seenUrl = ''
    /** 有没有进到后台里。决定超时那句话该说「没扫上」还是「进去了没拿到凭据」 */
    let reachedAdmin = false
    while (Date.now() < deadline) {
      if (win.isDestroyed()) return { ok: false, message: '登录窗口被关闭了' }
      const url = win.webContents.getURL()
      if (/mp\.weixin\.qq\.com\/cgi-bin\//.test(url)) reachedAdmin = true
      // 只记变化，别让一秒一次的轮询把日志刷满
      if (url !== seenUrl) {
        seenUrl = url
        mpLog(`登录窗口地址：${url.slice(0, 200)}`)
      }
      const token = await readToken(win)
      if (token) {
        this.token = token
        // 重新扫了码，上一次「会话已死」的结论作废
        this.aliveCheckedAt = 0
        loggedIn = true
        mpLog(`拿到后台 token（来自${lastTokenSource}），长度 ${token.length}`)
        onProgress?.({ stage: 'login', current: 1, total: 1, account: '', note: '登录成功' })
        /*
         * 登录成功后进来的是后台首页：左边一列导航、右边是内容，和登录页
         * 完全不是一种版式。这时要还原缩放、把窗口放宽，否则导航被挤成一条，
         * 用户想核对「导的是不是我这个号」都看不全。
         */
        try {
          win.webContents.setZoomFactor(1)
          win.setSize(1000, 760)
          win.center()
        } catch {
          /* 窗口已经没了就算了 */
        }
        /*
         * 扫码通过只说明拿到 token，不说明这个号有后台接口的权限。
         * 注册没走完的号能登录、能看见后台的外壳，但每个接口都回「未注册」——
         * 等跑到导出第 40 个号才炸，人只会以为这些号都没文章。先问一句。
         */
        const probe = await this.probeAccess()
        mpLog(probe.ok ? `登录后自检通过：${probe.message}` : `登录后自检没通过：${probe.message}`)
        if (!probe.ok) {
          // 只有真失效才清 token。网络抖一下、单接口被挡都不算——清了等于白扫一次
          if (!probe.keepLogin) this.token = ''
          onProgress?.({ stage: 'login', current: 1, total: 1, account: '', note: probe.message })
          return { ok: false, message: probe.message }
        }
        // 自检过了就把 cookie 按下去。限流也算「过」：接口是对的、权限是有的，
        // 只是这会儿不给调。登录态必须留住，半小时后直接点导出就行，别再扫一次。
        await this.persistLogin()
        const limited = probe.message === MP_LIMIT_TIP
        onProgress?.({ stage: 'login', current: 1, total: 1, account: '', note: probe.message })
        return { ok: true, message: probe.message, limited }
      }
      await sleep(1000)
      // 页面可能被用户点到了别的地址，回登录页继续等 token
      if (!win.webContents.getURL().includes('mp.weixin.qq.com')) {
        await win.loadURL(MpAdmin.LOGIN_URL).catch(() => undefined)
      }
    }
    return {
      ok: false,
      message: reachedAdmin
        ? '扫码成功了，后台也进去了，但没能从页面里取到 token（微信可能又改版）。现场已记进日志，先别重扫，告诉我一声。'
        : '等了 5 分钟没扫上，重新点一次即可'
    }
  }

  /**
   * 打开扫码页。
   *
   * 直接进 loginpage，而不是首页：首页只有一个「登录」按钮，二维码在点击之后
   * 才渲染，而且那一下点击发生在页面自己的事件回调里，程序化点很容易点空。
   *
   * 加载失败必须画出来。早先这里是 `.catch(() => undefined)`——失败就等于
   * 一个纯白的窗口，用户看着一片白，既不知道坏了什么，也不知道能做什么。
   */
  private static readonly LOGIN_URL =
    'https://mp.weixin.qq.com/cgi-bin/loginpage?t=wxm2-login&lang=zh_CN'

  /**
   * 先把窗口填上字，再去连网。
   *
   * 白窗口是这件事上最坏的一种表现：用户分不清是慢、是坏了、还是自己点错了。
   * 从点下按钮到登录页真正画出来，中间有 DNS、TLS、代理、微信服务端好几步，
   * 任何一步卡住都会让窗口空上十几秒。先摆一页本地写的说明，至少他知道
   * 「正在连」，也知道连不上时会自己说原因。
   */
  private async showOpening(win: BrowserWindow): Promise<void> {
    if (win.isDestroyed()) return
    const html = `<!doctype html><meta charset="utf-8">
<body style="margin:0;background:#fff;font:14px/1.8 system-ui,'Microsoft YaHei',sans-serif;color:#333">
<div style="padding:40px 28px">
  <div style="font-size:16px;font-weight:600;margin-bottom:10px">正在打开微信公众平台…</div>
  <div style="color:#666">马上会显示一个二维码，用微信扫一下即可。登录只在你这台机器上完成。</div>
  <div style="color:#999;font-size:12px;margin-top:22px">
    如果超过十几秒还是这个画面，说明这台机器到微信的路没走通，稍后会显示具体原因。
  </div>
</div></body>`
    await win
      .loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      .catch(() => undefined)
  }

  private async loadLoginPage(win: BrowserWindow): Promise<void> {
    // 试两次。第一次失败常常是代理还没完成握手、或者 DNS 刚起来，
    // 隔一秒再试往往就过了；直接甩一张报错页，用户会以为软件坏了。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await Promise.race([
          win.loadURL(MpAdmin.LOGIN_URL),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('12 秒没有任何回应')), 12_000)
          )
        ])
        /*
         * 「加载完成」不等于「画出来了」。
         *
         * 代理或网关返回一个空的 200 时，loadURL 一样 resolve，窗口却是纯白的——
         * 这正是最难查的一类：什么错误都没有，用户只知道点不开。所以这里再问一句
         * 页面上到底有没有字，没有就按失败处理。
         */
        const textLen = await win.webContents
          .executeJavaScript('document.body ? document.body.innerText.trim().length : 0')
          .catch(() => 0)
        if (Number(textLen) < 10) {
          if (attempt === 1) this.showLoadError(win, -1, '页面打开了，但没有任何内容')
          else await sleep(1500)
          continue
        }
        return
      } catch (error) {
        const e = error as { code?: number; description?: string; message?: string }
        const code = Number(e.code ?? -1)
        // -3 是被后续导航主动取消的加载，不是故障
        if (code === -3) return
        if (attempt === 1) {
          this.showLoadError(win, code, String(e.description ?? e.message ?? '未知错误'))
          return
        }
        await sleep(1500)
      }
    }
  }

  /**
   * 把网络错误画在窗口里。
   *
   * 白屏是最没用的错误提示：用户只知道「点不开」，我们这边什么线索都没有。
   * 这个页面把错误码摆出来，并给一个能自己点的重试——顺带一句「浏览器能开、
   * 程序开不了」是代理的典型症状，比让他去问人快。
   */
  private showLoadError(win: BrowserWindow, code: number, desc: string): void {
    if (win.isDestroyed()) return
    const esc = (s: string): string =>
      s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string)
    const html = `<!doctype html><meta charset="utf-8">
<body style="margin:0;font:14px/1.75 system-ui,'Microsoft YaHei',sans-serif;color:#222;background:#fff">
<div style="padding:26px 20px">
  <div style="font-size:16px;font-weight:600;margin-bottom:8px">登录页没打开</div>
  <div style="color:#666">错误码 <b>${code}</b> · ${esc(desc)}</div>
  <p style="color:#444;margin:14px 0 6px">这不是号的问题，是这台机器到微信公众平台的路没走通。常见两种：</p>
  <ul style="color:#444;padding-left:18px;margin:0 0 16px">
    <li>公司网络或代理要认证——浏览器能开，程序开不了</li>
    <li>杀毒软件拦了这个程序联网</li>
  </ul>
  <a href="${esc(MpAdmin.LOGIN_URL)}"
     style="display:inline-block;padding:9px 20px;background:#1f6feb;color:#fff;
            border-radius:6px;text-decoration:none">重试</a>
  <p style="color:#999;margin-top:18px;font-size:12px">
    如果一直打不开，可以先把这段错误码发给开发者。
  </p>
</div></body>`
    void win
      .loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      .catch(() => undefined)
  }

  /**
   * 页面加载后贴一条说明，并自动切到「扫码登录」。
   *
   * 登录页默认停在「使用账号登录」那一栏，二维码是 display:none。不切过去，
   * 用户看到的是一个要账号密码的表单——而他手里只有微信。切这一下用页面自己的
   * <a>，和用鼠标点没有区别，也不碰任何登录态。
   */
  private injectHint(win: BrowserWindow): void {
    const script = `(() => {
      if (document.getElementById('zhishu-hint')) return
      const bar = document.createElement('div')
      bar.id = 'zhishu-hint'
      bar.textContent = '用微信扫码登录你的公众号 · 登录后自动开始导出，不用再点别的'
      bar.style.cssText = 'position:fixed;left:0;top:0;right:0;z-index:99999;padding:9px 12px;' +
        'background:#1f6feb;color:#fff;font:13px/1.5 system-ui,sans-serif;text-align:center'
      document.body && document.body.appendChild(bar)
      // 切到扫码：找到那个写着「扫码登录」的链接点一下
      const switchToScan = () => {
        const link = Array.from(document.querySelectorAll('a'))
          .find((a) => (a.textContent || '').trim() === '扫码登录')
        if (link) link.click()
      }
      if (!switchToScan()) setTimeout(switchToScan, 800)

      /*
       * 二维码图片自己会加载失败，页面只摆一行「二维码加载失败 · 点击刷新」。
       * 那是 scanloginqrcode 这个接口偶发抽风，重试几次就好——不替用户点这一下，
       * 他看到的是一片空白加一行小字，会以为软件坏了。
       */
      let tries = 0
      const ensureQr = () => {
        const ok = Array.from(document.images).some(
          (i) => /scanloginqrcode/.test(i.src) && i.naturalWidth > 0
        )
        const failed = /二维码加载失败/.test(document.body ? document.body.innerText : '')
        if (ok && !failed) return
        if (tries >= 4) return
        tries += 1
        const refresh = Array.from(document.querySelectorAll('a,div,span,button'))
          .find((e) => /点击刷新|刷新/.test(e.textContent || '') && (e.textContent || '').length < 12)
        if (refresh) refresh.click()
        else switchToScan()
        setTimeout(ensureQr, 2200)
      }
      setTimeout(ensureQr, 2500)
    })()`
    const apply = (): void => {
      if (win.isDestroyed()) return
      // 错误页是 data: URL，别再往上贴扫码提示
      if (win.webContents.getURL().startsWith('data:')) return
      void win.webContents.executeJavaScript(script, true).catch(() => undefined)
    }
    win.webContents.on('did-finish-load', apply)
    apply()
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) this.win.destroy()
    this.win = null
    this.token = ''
  }

  /**
   * 在登录窗口的上下文里发一个后台接口请求。
   *
   * 直接 executeJavaScript 而不是主进程 fetch：同源请求会自动带上 cookie 和
   * Referer，这两样是后台接口最认的东西；主进程 fetch 得自己拼 header，
   * 少一样就回 -6。
   */
  private async callApi(path: string): Promise<Record<string, unknown> | null> {
    const win = this.win
    if (!win || win.isDestroyed()) return null
    const script = `(async () => {
      try {
        const r = await fetch(${JSON.stringify('https://mp.weixin.qq.com' + path)}, {
          credentials: 'include',
          headers: { 'Accept': 'application/json, text/plain, */*' }
        })
        const t = await r.text()
        try { return JSON.parse(t) } catch (e) { return { __raw: t.slice(0, 300) } }
      } catch (e) {
        return { __err: String(e && e.message ? e.message : e) }
      }
    })()`
    try {
      return (await win.webContents.executeJavaScript(script, true)) as Record<string, unknown> | null
    } catch {
      return null
    }
  }

  /** 撞限流就退避。不退避的话，后面每一个请求都会失败，还把登录态一起搭进去 */
  private async backoff(ret: number): Promise<void> {
    if (ret === RET_FREQ) {
      this.throttled += 1
      const wait = Math.min(90_000, 15_000 * this.throttled)
      await sleep(wait)
      return
    }
    this.throttled = 0
    await sleep(1500 + Math.random() * 1000)
  }

  /**
   * 从登录窗口里重新取一把 token。
   *
   * 后台会在某些时候把会话换新——撞上限流之后尤其明显。旧 token 再来就是
   * 200040 invalid csrf token：这不是没权限，也不是登录掉了，是手上这把钥匙
   * 过期了。重新从页面里拿一把、同一个请求再打一次，往往就通了。
   *
   * skipUrl 传 true 是有意的：地址栏里那一串多半还是旧的，先信页面里的。
   */
  private async refreshToken(): Promise<boolean> {
    const win = this.win
    if (!win || win.isDestroyed()) return false
    const fresh = await readToken(win, true)
    if (!fresh || fresh === this.token) return false
    mpLog(`后台换了 token（${this.token} → ${fresh}，来自${lastTokenSource}），用新的重试`)
    this.token = fresh
    return true
  }

  private apiUrl(path: string): string {
    const sep = path.includes('?') ? '&' : '?'
    return `${path}${sep}token=${this.token}&lang=zh_CN&f=json&ajax=1`
  }

  /** 按名字搜公众号，返回候选。后台一次最多回 5 条 */
  async searchBiz(query: string): Promise<MpAccountHit[]> {
    const path = this.apiUrl(
      `/cgi-bin/searchbiz?action=search_biz&begin=0&count=5&query=${encodeURIComponent(query)}`
    )
    const data = await this.callApi(path)
    if (!data) return []
    await this.assertJson(data)
    const resp = data.base_resp as { ret?: number; err_msg?: string } | undefined
    const ret = Number(resp?.ret ?? 0)
    if (ret !== 0) {
      this.lastError = String(resp?.err_msg ?? '').trim()
      mpLog(`搜「${query}」失败：ret=${ret} msg="${this.lastError}"`)
      // 限流同样不退避重试，理由见 listArticles
      if (ret === RET_FREQ) throw new MpApiDenied(ret, this.lastError || 'freq control')
      // token 被换掉了：重新取一把再搜一次，别急着说这个号没权限
      if (ret === 200040 || /csrf/i.test(this.lastError)) {
        if (await this.refreshToken()) return this.searchBiz(query)
        this.token = ''
        throw new MpAuthError('后台把这次会话作废了（invalid csrf token），请重新扫码')
      }
      await this.handleAuthRet(ret)
      await this.backoff(ret)
      return []
    }
    const list = (data.list as Record<string, unknown>[] | undefined) ?? []
    return list.map((x) => ({
      fakeid: String(x.fakeid ?? ''),
      nickname: String(x.nickname ?? ''),
      alias: String(x.alias ?? '')
    }))
  }

  /**
   * 后台正常只回 JSON。回 HTML 只有一种解释：请求被甩到登录页或验证页了。
   *
   * 这时候没有 base_resp，ret 按 0 算，列表按空算——一个「登录掉了」就会被
   * 说成「后台没有这个号」，人只会去怀疑号名写错了，越查越远。
   *
   * 但「被甩回非 JSON」不等于「整份登录态没了」：单个接口被风控弹一次验证页
   * 也会长这样。所以先复核一次会话，再决定是重扫还是跳过这个号。
   */
  private async assertJson(data: Record<string, unknown>): Promise<void> {
    if (typeof data.__raw !== 'string' && typeof data.__err !== 'string') return
    const raw = String(data.__raw ?? data.__err).replace(/\s+/g, ' ').slice(0, 160)
    mpLog(`接口回了非 JSON：${raw}`)
    if (await this.sessionAlive()) throw new MpApiDenied(-1, raw)
    this.token = ''
    throw new MpAuthError()
  }

  /** 上一次复核会话的时刻 / 结论。一个号只复核一次就够，别每个号都去敲微信 */
  private aliveCheckedAt = 0
  private aliveResult = false

  /**
   * 登录态还活着吗——用「搜号」当探针，不用 appmsg。
   *
   * 因为要回答的正是「searchbiz 通不通」，用 appmsg 去测等于拿被怀疑的对象
   * 自己证明自己。结论缓存 60 秒：一轮导出里连续几个号撞同一个墙时，
   * 不该每次都多发一个请求，那只会更快触发风控。
   */
  private async sessionAlive(): Promise<boolean> {
    if (Date.now() - this.aliveCheckedAt < 60_000) return this.aliveResult
    const path = this.apiUrl(
      '/cgi-bin/searchbiz?action=search_biz&begin=0&count=5&query=%E4%BA%BA%E6%B0%91%E6%97%A5%E6%8A%A5'
    )
    let data: Record<string, unknown> | null = null
    try {
      data = await Promise.race([
        this.callApi(path),
        new Promise<null>((r) => setTimeout(() => r(null), 8000))
      ])
    } catch {
      data = null
    }
    const resp = data?.base_resp as { ret?: number } | undefined
    const ret = Number(resp?.ret ?? 0)
    /*
     * 限流（200013）算「活着」。
     *
     * 后台回限流，前提是它认得出你是谁——会话死了只会回 200003 / -6。
     * 早先这里只认 ret===0，于是一旦碰上限流就判定「登录已失效」并清掉 token，
     * 把好好的登录态扔了，还让用户重扫。这个坑在 11-28 中午的自检里差点又踩一次。
     */
    const ok =
      !!data &&
      typeof data.__raw !== 'string' &&
      typeof data.__err !== 'string' &&
      (ret === 0 || ret === RET_FREQ)
    this.aliveCheckedAt = Date.now()
    this.aliveResult = ok
    if (!ok) this.token = ''
    mpLog(`登录态复核：${ok ? '仍然有效（还能搜号）' : '已失效'}`)
    return ok
  }

  /**
   * 登录后当场试一次「搜别的号」，看这个号到底有没有后台接口权限。
   *
   * 用「人民日报」当探针：它一定存在，且任何正常号都搜得到。返回空串表示没问题；
   * 返回非空就是一句能给用户看的话，里面带后台原文。
   *
   * 不走 searchBiz：那里撞限流会退避 15–90 秒，登录这一步不能卡这么久。
   */
  /**
   * 登录后自检：先确认能搜号，再确认能列文章。
   *
   * 结果分三态，因为「列不出文章」有三种完全不同的原因，处理方式也完全不同：
   *  - 通      两关都过，可以导出
   *  - 限流    接口通了，但微信在 freq control。这**恰恰证明这个号有列文章的
   *            权限**，只是这会儿调得太频繁——登录态必须留着，不能让用户重扫
   *  - 不通    真没权限，或者登录没生效，只能换号/重扫
   *
   * 11-28 中午那次实测回的就是 ret=200013 freq control。当时把它当成「自检
   * 没通过」并清掉了 token，等于把刚扫的码白扔了——这一次就够说明为什么
   * 限流不能和「没权限」混在一句话里。
   */
  private async probeAccess(): Promise<{ ok: boolean; keepLogin: boolean; message: string }> {
    const pass = (message = '登录成功'): { ok: boolean; keepLogin: boolean; message: string } => ({
      ok: true,
      keepLogin: true,
      message
    })
    const fail = (
      message: string,
      keepLogin = false
    ): { ok: boolean; keepLogin: boolean; message: string } => ({ ok: false, keepLogin, message })

    const path = this.apiUrl(
      '/cgi-bin/searchbiz?action=search_biz&begin=0&count=5&query=%E4%BA%BA%E6%B0%91%E6%97%A5%E6%8A%A5'
    )
    /*
     * 超时不能当成「没问题」。
     *
     * 以前这里超时返回空串，等于放行，然后导出那一步挨个号静默失败——
     * 用户看到的是「点了没反应，最后说 0 个号」。刚登录时后台要初始化，
     * 第一次请求慢一点很常见，所以给两次机会。两次都没响应多半是网络，
     * 登录态别动，重试一次就能接着用。
     */
    let data: Record<string, unknown> | null = null
    for (let attempt = 0; attempt < 2 && !data; attempt += 1) {
      data = await Promise.race([
        this.callApi(path),
        new Promise<null>((r) => setTimeout(() => r(null), 8000))
      ])
      if (!data) mpLog(`登录后自检第 ${attempt + 1} 次没有响应，重试`)
    }
    if (!data) {
      return fail(
        '登录成功了，但后台接口一次都没响应。先确认浏览器能打开 mp.weixin.qq.com，再点一次。',
        true
      )
    }
    if (typeof data.__raw === 'string' || typeof data.__err === 'string') {
      const raw = String(data.__raw ?? data.__err).replace(/\s+/g, ' ').slice(0, 160)
      mpLog(`登录后自检被甩回非 JSON：${raw}`)
      return fail('登录没生效：后台把请求甩回登录页了，重新扫一次。')
    }
    const resp = data.base_resp as { ret?: number; err_msg?: string } | undefined
    const ret = Number(resp?.ret ?? 0)
    if (ret !== 0) {
      const msg = String(resp?.err_msg ?? '').trim() || `ret=${ret}`
      mpLog(`自检搜号失败：ret=${ret} ${msg}`)
      if (AUTH_RET.has(ret)) return fail(`登录没生效（${msg}），重新扫一次。`)
      if (ret === RET_FREQ) return pass(MP_LIMIT_TIP)
      if (msg.includes('未注册')) {
        return fail(
          `这个号后台回「${msg}」——注册没走完。` +
            '去 mp.weixin.qq.com 把主体信息、管理员绑定补齐，' +
            '直到登录后能进后台首页（地址栏里有 token=），再回来扫。'
        )
      }
      return fail(`这个号后台回「${msg}」。换一个能正常发文、能打开「超链接 → 选择其他公众号」的号试试。`)
    }

    /*
     * 第二关：真的去列一次文章。
     *
     * 11-27 夜里就是栽在这一关——搜号连回两次 0，自检判「通过」，于是放行；
     * 结果第 2 个号一调 appmsg 就被拒，75 个号整轮停。搜号和列文章是两条
     * 权限，只验前一条，等于把整件事最脆的那一环留到最后才试。
     *
     * 拿「人民日报」当试样：它必然有文章，列不出就是接口的问题，与号名无关。
     */
    const hits = (data.list as Record<string, unknown>[] | undefined) ?? []
    const fakeid = String(hits[0]?.fakeid ?? '')
    if (!fakeid) {
      // 搜到了却拿不到 fakeid，属于后台结构变了，先放行但记下来
      mpLog('自检：搜号通了，但返回里没有 fakeid')
      return pass()
    }
    /*
     * 搜号和列文章之间隔 5 秒。
     *
     * 一开始只隔 1.2 秒，实测（11-28 中午）搜号刚返回 0、紧接着列文章就回
     * 200013 freq control。分不清是「这个号额度低」还是「敲得太密」，所以
     * 拉开间隔再试——这一步的结论决定后面导出该用多长的翻页间隔。
     */
    /*
     * 搜号和列文章之间隔 5 秒。
     *
     * 一开始只隔 1.2 秒，实测搜号刚返回 0、紧接着列文章就回 200013——
     * 分不清是「这个号额度低」还是「敲得太密」，所以拉开间隔再试。
     */
    await sleep(5000)
    const appPath = (): string =>
      this.apiUrl(
        `/cgi-bin/appmsg?action=list_ex&begin=0&count=5&fakeid=${encodeURIComponent(
          fakeid
        )}&type=9&query=`
      )
    let list: Record<string, unknown> | null = null
    /** 是不是真的「等过 20 秒再来一次还是被拦」——这决定后面怎么跟人说 */
    let triedAfterWait = false
    for (let attempt = 0; attempt < 3; attempt += 1) {
      list = await Promise.race([
        this.callApi(appPath()),
        new Promise<null>((r) => setTimeout(() => r(null), 8000))
      ])
      if (!list) {
        mpLog(`自检列文章第 ${attempt + 1} 次没有响应，重试`)
        continue
      }
      const probeResp = list.base_resp as { ret?: number; err_msg?: string } | undefined
      const probeRet = Number(probeResp?.ret ?? 0)
      const probeMsg = String(probeResp?.err_msg ?? '')
      /*
       * 200040 是「这把 token 不对了」。撞限流之后后台常把会话换新，旧 token
       * 立刻失效——11-28 16:00 那次就是这样：先 200013，等 20 秒再用同一把
       * token，回 200040。当时把它当成「这个号没权限」，跑去叫人换号，方向错了。
       */
      if (probeRet === 200040 || /csrf/i.test(probeMsg)) {
        mpLog(`自检列文章回 200040（${probeMsg}），换个新 token 再试`)
        if (attempt < 2 && (await this.refreshToken())) continue
        return fail('后台把这次会话作废了（invalid csrf token），重新扫一次码。')
      }
      // 限流等一下再试：撞上就放弃的话，「额度低」和「敲得密」永远分不清
      if (probeRet === RET_FREQ) {
        if (attempt < 2) {
          mpLog(`自检列文章撞限流（第 ${attempt + 1} 次），等 20 秒再换 token 重试`)
          await sleep(20_000)
          triedAfterWait = true
          await this.refreshToken()
          continue
        }
        // 等过、换过 token，回来的还是 freq control：这条通道对这个号就是关着的
        mpLog(MP_LIMIT_TIP)
        return fail(MP_LIMIT_TIP, true)
      }
      break
    }
    if (!list) {
      return fail('登录成功了，搜号也通，但列文章那一步没有响应。过几分钟再点一次。', true)
    }
    if (typeof list.__raw === 'string' || typeof list.__err === 'string') {
      const raw = String(list.__raw ?? list.__err).replace(/\s+/g, ' ').slice(0, 160)
      mpLog(`自检列文章被甩回非 JSON：${raw}`)
      // 会话还在就只是这一个接口被挡，登录态留着，别让人重扫
      return fail(
        '这个号能搜别的号，但列文章时后台回了网页而不是数据。' +
          '先点一次「全量导出」试试，还不行就换一个正常发过文的号。',
        await this.sessionAlive()
      )
    }
    const lresp = list.base_resp as { ret?: number; err_msg?: string } | undefined
    const lret = Number(lresp?.ret ?? 0)
    if (lret === 0) {
      const got = (list.app_msg_list as unknown[] | undefined)?.length ?? 0
      mpLog(
        `登录后自检通过：搜号与列文章都通（试样拿到 ${got} 篇）` +
          (triedAfterWait ? '，注意它是等了一轮之后才通的' : '')
      )
      return pass()
    }
    const lmsg = String(lresp?.err_msg ?? '').trim() || `ret=${lret}`
    mpLog(`自检列文章失败：ret=${lret} ${lmsg}`)
    if (AUTH_RET.has(lret)) {
      return fail(
        `这个号能搜别的号，但列文章时后台回「${lmsg}」。` +
          '两条权限不在一起——换一个平时真的在发文、能打开「超链接 → 选择其他公众号」的号。',
        await this.sessionAlive()
      )
    }
    return fail(`列文章时后台回「${lmsg}」。换一个正常发过文的号试试。`, true)
  }

  /**
   * 撞上「登录失效」族的返回码。
   *
   * 以前一律当场 throw MpAuthError、整轮导出停下。问题是 -6 / 200003 这两个码
   * 也会在**单个接口**上没有权限时回来——搜号能过、列文章不行。一个号不行
   * 就宣布整轮失败，等于把 75 个号一起扔了。所以先复核会话：会话活着就只是
   * 这个接口被拒，抛 MpApiDenied 让调用方跳过继续。
   */
  private async handleAuthRet(ret: number): Promise<void> {
    if (!AUTH_RET.has(ret)) return
    const detail = this.lastError || `ret=${ret}`
    if (await this.sessionAlive()) throw new MpApiDenied(ret, detail)
    this.token = ''
    throw new MpAuthError(`登录已过期（${detail}），请重新扫码`)
  }

  /**
   * 列某个号的文章。begin 从 0 开始，拉到空为止。
   *
   * count 默认给 20：后台这个接口一页的上限就是 20，一页多拿四条，
   * 两百篇的号能少跑三十来次请求——而请求次数正是这条通道最贵的东西。
   * 万一哪天后台把大页砍了（回空但 begin=0），调用方会退回 5 条慢慢拉。
   */
  async listArticles(
    fakeid: string,
    begin: number,
    pageSize = 20,
    triedRefresh = false
  ): Promise<MpArticleRow[]> {
    const path = this.apiUrl(
      `/cgi-bin/appmsg?action=list_ex&begin=${begin}&count=${pageSize}&fakeid=${encodeURIComponent(
        fakeid
      )}&type=9&query=`
    )
    const data = await this.callApi(path)
    if (!data) return []
    await this.assertJson(data)
    const resp = data.base_resp as { ret?: number; err_msg?: string } | undefined
    const ret = Number(resp?.ret ?? 0)
    if (ret !== 0) {
      this.lastError = String(resp?.err_msg ?? '').trim()
      // 把请求形态一起记下来：同一个 fakeid，count=5 通、count=20 不通的话，
      // 唯一的差别就在这行日志里，不写就永远只能靠猜
      mpLog(
        `列文章失败 fakeid=${fakeid} begin=${begin} count=${pageSize} ` +
          `ret=${ret} msg="${this.lastError}"`
      )
      /*
       * 限流不能退避重试。
       *
       * 200013 是「你调太快了」，继续敲只会把封禁窗口拖得更长——昨晚那一轮
       * 就是一次请求就撞上，如果当时还退避重试三遍，只会更糟。立刻交给上层，
       * 由它决定「停一轮，等半小时」。
       */
      if (ret === RET_FREQ) throw new MpApiDenied(ret, this.lastError || 'freq control')
      // token 被换掉了：重新取一把，同一个请求再打一次，别急着宣布这个号没权限
      if (ret === 200040 || /csrf/i.test(this.lastError)) {
        if (!triedRefresh && (await this.refreshToken())) {
          return this.listArticles(fakeid, begin, pageSize, true)
        }
        this.token = ''
        throw new MpAuthError('后台把这次会话作废了（invalid csrf token），请重新扫码')
      }
      await this.handleAuthRet(ret)
      await this.backoff(ret)
      return []
    }
    const list = (data.app_msg_list as Record<string, unknown>[] | undefined) ?? []
    const out: MpArticleRow[] = []
    for (const item of list) {
      const url = String(item.link ?? '')
      if (!url) continue
      const key = articleUrlKey(url)
      if (!key) continue
      out.push({
        url,
        urlKey: key,
        title: String(item.title ?? '').replace(/&nbsp;/g, ' ').trim(),
        publishedAt: fmtTime(Number(item.create_time ?? 0)) || null,
        school: '',
        account: ''
      })
    }
    return out
  }

  /**
   * 按「学校 + 号名」把整本历史拉下来。
   *
   * 每个源拉到 app_msg_list 为空为止。后台一页 20 条，一个号发过几百篇的话
   * 就是十几次请求——所以每页之间必须留间隔，撞限流还要退避。
   *
   * 选号这一步不再「挑不出就用第一条」。搜「复旦大学学生会」时，后台会把
   * 复旦附中、复旦学报一起返回来；挑不出就意味着这些都不是我们要的号，
   * 硬取第一条等于把附中的稿子算进复旦，而且从此每轮都错。宁可报「没找到」，
   * 把候选名字带回去让人认。
   */
  /**
   * 按「学校 + 号名」把整本历史拉下来，支持从断点续采。
   *
   * 为什么要断点：appmsg 接口按**条数**限流，实测别人踩出来的结论是一次取到
   * 600 条左右就容易回 200013，1100 条基本必撞，冷却 1~2 小时。上千篇的号
   * 一天装不下，只能一天往前推一截。位置存在 bench_source.mp_begin 里。
   *
   * 为什么要 limit：一个号把当天的额度吃满，其余七十多个号就一篇也拿不到。
   * 与其让复旦独占 500 条，不如让它一天拿 300、剩下的号各拿几十。
   */
  async exportAccount(
    school: string,
    accountName: string,
    onProgress?: (note: string) => void,
    opts: { begin?: number; fakeid?: string; limit?: number } = {}
  ): Promise<{
    rows: MpArticleRow[]
    nextBegin: number
    done: boolean
    fakeid: string
    /** 本轮向微信实际要了多少条。上层按它扣当天配额 */
    consumed: number
  }> {
    if (!this.logged) throw new MpAuthError()
    // 清掉上一个号留下的错误，免得这个号明明没出错，却念着上一号的报错
    this.lastError = ''

    const startBegin = Math.max(0, Math.floor(opts.begin ?? 0))
    const limit = Math.max(1, Math.floor(opts.limit ?? 300))
    const nothing = (
      fakeid = ''
    ): {
      rows: MpArticleRow[]
      nextBegin: number
      done: boolean
      fakeid: string
      consumed: number
    } => ({
      rows: [],
      nextBegin: startBegin,
      done: false,
      fakeid,
      consumed: 0
    })

    /*
     * 有 fakeid 就不搜了。搜号虽然不吃 appmsg 的额度，但 75 个号每轮都搜一遍
     * 也要好几分钟，而且多一处会失败的地方。
     */
    let target: MpAccountHit | null = null
    if (opts.fakeid) {
      target = { fakeid: opts.fakeid, nickname: accountName, alias: '' }
      mpLog(`「${accountName}」沿用上次记下的 fakeid`)
    } else {
      const hits = await this.searchBiz(accountName)
      mpLog(
        `搜「${accountName}」→ 候选 ${hits.length} 个` +
          (this.lastError ? `；后台原文「${this.lastError}」` : '')
      )
      target = pickAccount(hits, school, accountName)
      if (!target) {
        const names = hits.slice(0, 5).map((h) => h.nickname).join('、')
        mpLog(`「${accountName}」挑不出对应的号，跳过；候选：${names || '(空)'}`)
        // 有后台原文就念原文。这一步的三种失败（没权限 / 限流 / 号名不对）
        // 处理方式完全不同，含糊成一句「搜不到」等于没给线索
        onProgress?.(
          this.lastError
            ? `后台回「${this.lastError}」`
            : hits.length
              ? `搜到 ${hits.slice(0, 3).map((h) => h.nickname).join('、')}，都不是这个号`
              : '后台搜不到这个号'
        )
        return nothing()
      }
      mpLog(`「${accountName}」匹配到「${target.nickname}」`)
    }
    const fakeid = target.fakeid
    const nick = target.nickname

    /*
     * 从上次停下的地方往回退一页再接着取。
     *
     * 这中间号可能发了新文章，而新文章是从前往后插的——后面所有位置会整体
     * 往后挤。只按存下来的 begin 直冲，就会漏掉被挤过去的几条；往回退一页、
     * 交给 urlKey 去重，比算偏移量稳，代价是最多重复 20 条。
     */
    let pageSize = 5
    const startAt = startBegin === 0 ? 0 : Math.max(0, startBegin - 20)
    if (startBegin > 0) mpLog(`「${accountName}」从第 ${startAt} 条续采（上次停在 ${startBegin}）`)

    let first = await this.listArticles(fakeid, startAt, pageSize)
    if (!first.length) {
      onProgress?.(
        this.lastError
          ? `${nick}：后台回「${this.lastError}」`
          : `${nick} 没有可读的文章`
      )
      return nothing(fakeid)
    }
    if (first.length >= pageSize) {
      // 通道确认可用，试一次大页。失败就守着 5 条，不为省请求把通道搞坏
      await sleep(1200)
      let bigger: MpArticleRow[] = []
      try {
        bigger = await this.listArticles(fakeid, startAt, 20)
      } catch (error) {
        // 大页被拒只说明这条路不通，吞掉继续翻小页；
        // 但登录真失效了必须冒泡，否则会一路空转到最后一个号
        if (!(error instanceof Error) || error.name !== 'MpApiDenied') throw error
        bigger = []
      }
      if (bigger.length > first.length) {
        pageSize = 20
        first = bigger
        mpLog(`「${accountName}」大页可用，一页 ${bigger.length} 篇`)
      } else {
        mpLog(`「${accountName}」大页不可用，按一页 ${pageSize} 篇走`)
      }
    }

    const rows: MpArticleRow[] = []
    const seen = new Set<string>()
    let nextBegin = startBegin
    let done = false
    let consumed = 0

    for (let page = 0; ; page += 1) {
      const begin = startAt + page * pageSize
      let batch: MpArticleRow[]
      try {
        batch = page === 0 ? first : await this.listArticles(fakeid, begin, pageSize)
      } catch (error) {
        /*
         * 中途撞限流时，已经取到的部分不能跟着异常一起丢。
         *
         * 一页 20 条，翻到第 3 页被拦，前两页的 40 条是真金白银换来的——
         * 抛出去等于白烧，下一轮还得重取一遍。这里先收下，把断点停在
         * 已经拿到的位置，剩下的交给下一轮。
         */
        if (rows.length && error instanceof Error && error.name === 'MpApiDenied') {
          mpLog(`「${accountName}」中途被挡，先收下已取到的 ${rows.length} 篇，断点停在 ${nextBegin}`)
          break
        }
        throw error
      }
      if (!batch.length) {
        done = true
        break
      }
      for (const r of batch) {
        if (seen.has(r.urlKey)) continue
        seen.add(r.urlKey)
        rows.push({ ...r, school, account: nick })
      }
      consumed += batch.length
      // 续采时第一页是重复的，不能让进度倒回去
      nextBegin = Math.max(nextBegin, begin + batch.length)
      onProgress?.(`${nick} 已取 ${rows.length} 篇（第 ${page + 1} 页）`)
      if (batch.length < pageSize) {
        done = true
        break
      }
      if (consumed >= limit) break
      await sleep(1400 + Math.random() * 900)
    }
    if (!done) {
      mpLog(`「${accountName}」本轮取满 ${consumed} 条，停在第 ${nextBegin} 条，下次接着采`)
    }
    return { rows, nextBegin, done, fakeid, consumed }
  }
}
