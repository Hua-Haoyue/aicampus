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

import { BrowserWindow } from 'electron'
import { articleUrlKey } from '../../../shared/benchmark'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 后台登录态是 4 天。用持久 partition 存着，中途重启应用不用重扫 */
const PARTITION = 'persist:mpadmin'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/126.0.0.0 Safari/537.36'

/** 后台的频率限制码。撞上就得退避，硬顶只会把登录态一起搞废 */
const RET_FREQ = 200013

/**
 * 登录失效的返回码。
 *
 * 后台 token 是 4 天，但换设备、改密码、被挤下线都会提前作废。失效时接口不报错，
 * 而是安静地回 -6 / 200003 和一份空列表——不认这个码，界面就会显示「这个号
 * 一篇文章都没有」，用户会以为号选错了。所以必须当场把它认出来。
 */
const AUTH_RET = new Set([-6, 200002, 200003])

export class MpAuthError extends Error {
  constructor() {
    super('登录已过期，请重新扫码')
    this.name = 'MpAuthError'
  }
}

export interface MpLoginResult {
  ok: boolean
  message: string
}

export interface MpAccountHit {
  fakeid: string
  nickname: string
  alias: string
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

/**
 * 从搜索结果的若干候选里挑出这个号。
 *
 * 搜「复旦大学」会同时返回复旦附中、复旦学报、复旦管院——不挑就等于把
 * 附中和学报的文章算进复旦。判据是「名字里有校名主干」，主干取去掉
 * 「大学/学院」后的两到四个字（复旦、同济、上科大）。
 */
export function pickAccount(hits: MpAccountHit[], school: string): MpAccountHit | null {
  if (!hits.length) return null
  const core = school
    .replace(/(大学|学院|学校|职业技术)/g, '')
    .replace(/^上海/, '')
    .trim()
  if (!core) return hits[0]
  const scored = hits.map((h) => {
    const name = h.nickname || ''
    let score = 0
    if (name.includes(core)) score += 10
    if (name.includes(school)) score += 6
    if (/(学生会|研究生会|团委|共青团|社团|青年|学生会联合会|研究生会主席团)/.test(name)) score += 3
    // 附中、附小、学报、出版社都不是我们要的校园活动号
    if (/(附中|附小|附属|学报|出版社|期刊|杂志社|继续教育|网络教育|自考)/.test(name)) score -= 12
    return { h, score }
  })
  scored.sort((a, b) => b.score - a.score)
  return scored[0].score > 0 ? scored[0].h : null
}

export class MpAdmin {
  private win: BrowserWindow | null = null
  private token = ''
  /** 连续撞限流的次数，用来决定退避多久 */
  private throttled = 0

  get logged(): boolean {
    return !!this.token && !!this.win && !this.win.isDestroyed()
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

    const win = new BrowserWindow({
      width: 500,
      height: 760,
      parent: parent ?? undefined,
      modal: false,
      title: '扫码登录公众号（只需一次，用于批量导出文章列表）',
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        // 登录页要能正常跑脚本；但不需要给它任何 Node 能力
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        // 扫码页上的二维码是图片，这里必须允许加载
        images: true
      }
    })
    win.webContents.setUserAgent(UA)
    this.win = win
    win.on('closed', () => {
      if (this.win === win) this.win = null
    })

    await win.loadURL('https://mp.weixin.qq.com/').catch(() => undefined)
    this.injectHint(win)

    const deadline = Date.now() + 5 * 60_000
    while (Date.now() < deadline) {
      if (win.isDestroyed()) return { ok: false, message: '登录窗口被关闭了' }
      const url = win.webContents.getURL()
      const hit = /[?&]token=(\d{4,})/.exec(url)
      if (hit) {
        this.token = hit[1]
        onProgress?.({ stage: 'login', current: 1, total: 1, account: '', note: '登录成功' })
        // 登录成功后把窗口缩到一边，别挡着用户看进度
        try {
          win.setSize(420, 560)
        } catch {
          /* 窗口已经没了就算了 */
        }
        return { ok: true, message: '登录成功' }
      }
      await sleep(1000)
      // 页面可能被用户点到了别的地址，回首页继续等 token
      if (!win.webContents.getURL().includes('mp.weixin.qq.com')) {
        await win.loadURL('https://mp.weixin.qq.com/').catch(() => undefined)
      }
    }
    return { ok: false, message: '等了 5 分钟没扫上，重新点一次即可' }
  }

  /** 页面加载后在顶部贴一条说明，否则用户不知道该干什么 */
  private injectHint(win: BrowserWindow): void {
    const script = `(() => {
      if (document.getElementById('zhishu-hint')) return
      const bar = document.createElement('div')
      bar.id = 'zhishu-hint'
      bar.textContent = '用微信扫码登录你的公众号 · 登录后自动开始导出，不用再点别的'
      bar.style.cssText = 'position:fixed;left:0;top:0;right:0;z-index:99999;padding:9px 12px;' +
        'background:#1f6feb;color:#fff;font:13px/1.5 system-ui,sans-serif;text-align:center'
      document.body && document.body.appendChild(bar)
    })()`
    const apply = (): void => {
      if (win.isDestroyed()) return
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
    const ret = Number((data.base_resp as { ret?: number } | undefined)?.ret ?? 0)
    if (ret !== 0) {
      this.throwIfAuth(ret)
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

  /** 登录失效就立刻把状态清掉并抛出去，别让它伪装成「没有文章」 */
  private throwIfAuth(ret: number): void {
    if (!AUTH_RET.has(ret)) return
    this.token = ''
    throw new MpAuthError()
  }

  /**
   * 列某个号的文章。begin 从 0 开始，拉到空为止。
   *
   * count 默认给 20：后台这个接口一页的上限就是 20，一页多拿四条，
   * 两百篇的号能少跑三十来次请求——而请求次数正是这条通道最贵的东西。
   * 万一哪天后台把大页砍了（回空但 begin=0），调用方会退回 5 条慢慢拉。
   */
  async listArticles(fakeid: string, begin: number, pageSize = 20): Promise<MpArticleRow[]> {
    const path = this.apiUrl(
      `/cgi-bin/appmsg?action=list_ex&begin=${begin}&count=${pageSize}&fakeid=${encodeURIComponent(
        fakeid
      )}&type=9&query=`
    )
    const data = await this.callApi(path)
    if (!data) return []
    const ret = Number((data.base_resp as { ret?: number } | undefined)?.ret ?? 0)
    if (ret !== 0) {
      this.throwIfAuth(ret)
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
  async exportAccount(
    school: string,
    accountName: string,
    onProgress?: (note: string) => void
  ): Promise<MpArticleRow[]> {
    if (!this.logged) throw new MpAuthError()
    const hits = await this.searchBiz(accountName)
    const target = pickAccount(hits, school)
    if (!target) {
      onProgress?.(
        hits.length
          ? `搜到 ${hits.slice(0, 3).map((h) => h.nickname).join('、')}，都不是这个号`
          : '后台搜不到这个号'
      )
      return []
    }

    const rows: MpArticleRow[] = []
    const seen = new Set<string>()
    // 页大小先按 20 试。后台把大页关掉的那天，第一页会是空的，
    // 这时候退回 5 条一页重来——总比整条通道静静地什么都不返回好。
    let pageSize = 20
    let first = await this.listArticles(target.fakeid, 0, pageSize)
    if (!first.length) {
      pageSize = 5
      first = await this.listArticles(target.fakeid, 0, pageSize)
    }
    if (!first.length) {
      onProgress?.(`${target.nickname} 没有可读的文章`)
      return []
    }

    // 600 篇封顶（按 5 条一页算就是 120 页）。设上限是为了账号异常时不至于死循环
    const maxPages = 120
    for (let page = 0; page < maxPages; page += 1) {
      const batch = page === 0 ? first : await this.listArticles(target.fakeid, page * pageSize, pageSize)
      if (!batch.length) break
      for (const r of batch) {
        if (seen.has(r.urlKey)) continue
        seen.add(r.urlKey)
        rows.push({ ...r, school, account: target.nickname })
      }
      onProgress?.(`${target.nickname} 已取 ${rows.length} 篇（第 ${page + 1} 页）`)
      if (batch.length < pageSize) break
      await sleep(1400 + Math.random() * 900)
    }
    return rows
  }
}
