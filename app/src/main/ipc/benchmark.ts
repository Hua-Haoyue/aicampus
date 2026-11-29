/**
 * 对标库 IPC 注册。
 *
 * 与 im 模块同样的写法：只依赖一个最小的 ipcMain 接口，不 import electron，
 * 这样这段注册逻辑可以脱离 Electron 单测。真正接入时在 ipc/index.ts 里传真的进来。
 */

import type {
  BenchArticleFilter,
  BenchSourceCategory
} from '../../shared/benchmark'
import { BENCH_IPC, BENCH_PROGRESS_CHANNEL } from '../../shared/benchmark'
import type { BenchmarkService } from '../services/benchmark/service'

export interface BenchIpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void
}

/**
 * 选文件并读出文本的能力，由宿主注入。
 *
 * 不直接 import electron：这段注册逻辑要能脱离 Electron 单测，
 * 「弹框、读盘」本来也是宿主的事，服务层不该知道窗口在哪。
 */
export interface BenchFilePicker {
  pickTextFile?: () => Promise<{ path: string; text: string } | null>
  /**
   * 排错用的落盘日志。由宿主注入（和 electron 的 startup.log 同一个文件），
   * 这里不 import electron，才能保持这段逻辑可脱离 Electron 单测。
   */
  log?: (message: string) => void
  /**
   * 公众号后台全量导出。由宿主注入，因为「开窗口等扫码」只有主进程能做，
   * 而这段注册逻辑要能脱离 Electron 单测。
   */
  mp?: {
    /** 会顺手试着复活上次的登录态（cookie 还在就自动续上），所以是异步的 */
    isLogged: () => Promise<boolean>
    login: () => Promise<{ ok: boolean; message: string }>
    exportOne: (
      school: string,
      name: string,
      onProgress: (note: string) => void,
      opts: { begin: number; fakeid: string; limit: number }
    ) => Promise<{
      rows: {
        urlKey: string
        url: string
        title: string
        publishedAt: string | null
        school: string
        account: string
      }[]
      nextBegin: number
      done: boolean
      fakeid: string
      consumed: number
    }>
  }
}

function asFilter(value: unknown): BenchArticleFilter {
  const raw = (value ?? {}) as Record<string, unknown>
  const pick = (key: string): string | undefined =>
    typeof raw[key] === 'string' && (raw[key] as string).trim() ? (raw[key] as string) : undefined
  return {
    school: pick('school'),
    kind: pick('kind'),
    from: pick('from'),
    to: pick('to'),
    keyword: pick('keyword'),
    secondNoticeOnly: raw.secondNoticeOnly === true,
    limit: typeof raw.limit === 'number' ? raw.limit : undefined,
    offset: typeof raw.offset === 'number' ? raw.offset : undefined
  }
}

/**
 * 进度只推给发起调用的那个窗口。
 *
 * 多开窗口时广播到别人那儿去，会让人在没点过任何按钮的窗口里看到进度条乱跑。
 */
function progressTo(event: unknown, label: string) {
  const sender = (event as { sender?: { send?: (channel: string, payload: unknown) => void } })
    ?.sender
  return (p: { current: number; total: number; account: string; note: string }): void => {
    // 必须写成 sender.send(...) 而不是先把 send 取出来再调：
    // WebContents.send 依赖 this，取出来单独调会变成 undefined，报
    // "Cannot read properties of undefined (reading '_sendToMainFrame')"。
    sender?.send?.(BENCH_PROGRESS_CHANNEL, { school: label, ...p })
  }
}

export function registerBenchIpc(
  ipcMain: BenchIpcMainLike,
  service: BenchmarkService,
  deps: BenchFilePicker = {}
): void {
  ipcMain.handle(BENCH_IPC.benchSources, () => service.sources())

  ipcMain.handle(BENCH_IPC.benchSourceAdd, (_e, input: unknown) => {
    const raw = (input ?? {}) as Record<string, unknown>
    return service.addSource({
      ghId: typeof raw.ghId === 'string' ? raw.ghId : undefined,
      name: typeof raw.name === 'string' ? raw.name : '',
      school: typeof raw.school === 'string' ? raw.school : '',
      category: (typeof raw.category === 'string' ? raw.category : 'student_union') as BenchSourceCategory
    })
  })

  ipcMain.handle(BENCH_IPC.benchSourceToggle, (_e, id: unknown, enabled: unknown) => {
    if (typeof id !== 'number') return false
    service.toggleSource(id, enabled !== false)
    return true
  })

  ipcMain.handle(BENCH_IPC.benchSourceRemove, (_e, id: unknown) => {
    if (typeof id !== 'number') return false
    service.removeSource(id)
    return true
  })

  ipcMain.handle(BENCH_IPC.benchArticles, (_e, filter: unknown) => service.articles(asFilter(filter)))

  ipcMain.handle(BENCH_IPC.benchArticle, (_e, id: unknown) =>
    typeof id === 'number' ? service.article(id) : null
  )

  ipcMain.handle(BENCH_IPC.benchImportLinks, (_e, text: unknown, school: unknown) =>
    service.importLinks(typeof text === 'string' ? text : '', typeof school === 'string' ? school : '')
  )

  /**
   * 整份文件导入。
   *
   * 工具导出的列表动辄几千行，粘贴框扛不住，也不该让人手动复制。
   * 取消选文件不算失败，返回 canceled 让界面安静地什么都不做。
   */
  ipcMain.handle(BENCH_IPC.benchImportFile, async (_e, school: unknown) => {
    const empty = { canceled: true, file: '', accepted: 0, duplicated: 0, invalid: 0, accounts: 0 }
    if (!deps.pickTextFile) return empty
    const picked = await deps.pickTextFile()
    if (!picked) return empty
    return {
      canceled: false,
      file: picked.path,
      ...service.importLinks(picked.text, typeof school === 'string' ? school : '')
    }
  })

  ipcMain.handle(BENCH_IPC.benchFetch, (_e, limit: unknown) =>
    service.runFetch(typeof limit === 'number' ? limit : 20, progressTo(_e, '采集正文'))
  )

  ipcMain.handle(BENCH_IPC.benchExtract, (_e, limit: unknown) =>
    service.runExtract(typeof limit === 'number' ? limit : 20, progressTo(_e, '抽字段'))
  )

  ipcMain.handle(BENCH_IPC.benchStats, () => service.stats())
  // 后台补数据的状态。界面隔几秒问一次，不推送——它不是进度条那种要实时的东西，
  // 推来推去反而会在用户切到别的页面时白耗 IPC
  ipcMain.handle(BENCH_IPC.benchHarvestStatus, () => service.harvestStatus())
  ipcMain.handle(BENCH_IPC.benchSchools, () => service.schools())
  ipcMain.handle(BENCH_IPC.benchKinds, () => service.kinds())

  ipcMain.handle(BENCH_IPC.benchBrief, (_e, filter: unknown) => service.brief(asFilter(filter)))
  ipcMain.handle(BENCH_IPC.benchReport, (_e, filter: unknown) => service.report(asFilter(filter)))

  // ---------------- v1.0：按学校采集 ----------------

  ipcMain.handle(BENCH_IPC.benchSchoolList, () => service.schoolList())

  ipcMain.handle(BENCH_IPC.benchSchoolToggle, (_e, name: unknown, enabled: unknown) => {
    if (typeof name !== 'string' || !name.trim()) return false
    service.toggleSchool(name, enabled !== false)
    return true
  })

  ipcMain.handle(BENCH_IPC.benchSchoolHome, (_e, name: unknown) => {
    if (typeof name !== 'string' || !name.trim()) return false
    service.setHomeSchool(name)
    return true
  })

  ipcMain.handle(BENCH_IPC.benchSchoolCandidates, (_e, name: unknown) =>
    typeof name === 'string' ? service.candidates(name) : []
  )

  ipcMain.handle(
    BENCH_IPC.benchDiscover,
    async (event: unknown, name: unknown, accounts: unknown) => {
      if (typeof name !== 'string' || !name.trim()) throw new Error('没指定学校')
      const list = Array.isArray(accounts)
        ? accounts.filter((a): a is string => typeof a === 'string')
        : undefined
      // 进度往发起调用的那个窗口回推：多窗口时不能广播到别人那儿去
      const sender = (event as { sender?: { send?: (channel: string, payload: unknown) => void } })
        ?.sender
      return service.discover(name, list, (p) => {
        // 同 progressTo：方法要带着 this 调，不能先把函数取出来
        sender?.send?.(BENCH_PROGRESS_CHANNEL, { school: name, ...p })
      })
    }
  )

  ipcMain.handle(BENCH_IPC.benchProspects, (_e, school: unknown) =>
    service.prospects(typeof school === 'string' && school.trim() ? school : undefined)
  )

  /**
   * 深度采集（搜狗）。
   *
   * 这个调用会跑很久：一个号翻十页、每篇再开一次浏览器，几分钟到几十分钟都有。
   * 所以进度必须一路往回推，否则界面上就是一个永远转圈的按钮，
   * 用户没法判断是在跑还是卡死了。
   */
  ipcMain.handle(
    BENCH_IPC.benchDeepCollect,
    async (event: unknown, name: unknown, options: unknown) => {
      if (typeof name !== 'string' || !name.trim()) throw new Error('没指定学校')
      const opts = (options ?? {}) as { accounts?: unknown; limit?: unknown; perAccount?: unknown }
      const accounts = Array.isArray(opts.accounts)
        ? opts.accounts.filter((a): a is string => typeof a === 'string')
        : undefined
      const limit = typeof opts.limit === 'number' ? opts.limit : undefined
      const perAccount = typeof opts.perAccount === 'number' ? opts.perAccount : undefined
      const sender = (event as { sender?: { send?: (channel: string, payload: unknown) => void } })
        ?.sender
      return service.deepCollect(name, { accounts, limit, perAccount }, (p) => {
        // 把「第几篇 / 共几篇」塞进 note，界面只有一个进度条位置可放
        const tail = p.articleTotal ? `（第 ${p.articleIndex}/${p.articleTotal} 篇）` : ''
        sender?.send?.(BENCH_PROGRESS_CHANNEL, {
          school: name,
          current: p.current,
          total: p.total,
          account: p.account,
          note: `${p.note}${tail}`
        })
      })
    }
  )

  ipcMain.handle(BENCH_IPC.benchSeedImport, (_e, school: unknown) =>
    service.seedImport(typeof school === 'string' && school.trim() ? school : undefined)
  )

  /**
   * 合集采集。
   *
   * 参数只有一个可选的 school：不传就按「最久没探过的源」顺序探一批。
   * 进度照样推回发起窗口——一个源要下一篇 4MB 的文章页，几十个源跑起来要几十秒，
   * 没有进度就是一块不知道死没死的按钮。
   */
  ipcMain.handle(BENCH_IPC.benchMineAlbums, async (event: unknown, options: unknown) => {
    const raw = (options ?? {}) as Record<string, unknown>
    const school = typeof raw.school === 'string' && raw.school.trim() ? raw.school.trim() : undefined
    const num = (key: string): number | undefined =>
      typeof raw[key] === 'number' ? (raw[key] as number) : undefined
    const sender = (event as { sender?: { send?: (channel: string, payload: unknown) => void } })
      ?.sender
    return service.mineAlbums(
      { school, maxSources: num('maxSources'), maxPages: num('maxPages'), rescanDays: num('rescanDays') },
      (p) => {
        sender?.send?.(BENCH_PROGRESS_CHANNEL, {
          school: school ?? '全部源',
          current: p.current,
          total: p.total,
          account: p.account,
          note: p.note
        })
      }
    )
  })

  ipcMain.handle(BENCH_IPC.benchAudit, () => service.audit())

  // 入参来自渲染进程，只能当它是「一串不知道是什么的东西」处理：
  // 过滤掉非整数，别把 NaN 带进 SQL 参数
  ipcMain.handle(BENCH_IPC.benchMarkNotActivity, (_e, id: unknown) => {
    const aid = Number(id)
    if (!Number.isInteger(aid) || aid <= 0) return false
    return service.markNotActivity(aid)
  })

  ipcMain.handle(BENCH_IPC.benchMarkNotActivityMany, (_e, ids: unknown) =>
    service.markNotActivityMany(
      Array.isArray(ids) ? ids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0) : []
    )
  )

  ipcMain.handle(BENCH_IPC.benchSourceSchool, (_e, id: unknown, school: unknown) => {
    const sid = Number(id)
    if (!Number.isInteger(sid) || sid <= 0) return false
    return service.setSourceSchool(sid, typeof school === 'string' ? school : '')
  })

  ipcMain.handle(BENCH_IPC.benchPurgeSources, (_e, ids: unknown) =>
    service.purgeSources(
      Array.isArray(ids) ? ids.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0) : []
    )
  )

  ipcMain.handle(BENCH_IPC.benchHomeCompare, (_e, articleId: unknown) =>
    typeof articleId === 'number' ? service.homeCompare(articleId) : []
  )

  // ---------------- 灵感库 ----------------
  //
  // 这一组接口只读库里已有的数据，不联网。筛选/排序/检索全在主进程算完再返回，
  // 界面拿到就能直接渲染——把人名、分数、依据分几次取会多出好几个 loading 态。

  ipcMain.handle(BENCH_IPC.benchInsights, (_event: unknown, filter: unknown) => {
    const raw = (filter ?? {}) as Record<string, unknown>
    const num = (k: string): number | undefined =>
      typeof raw[k] === 'number' && Number.isFinite(raw[k] as number) ? (raw[k] as number) : undefined
    const str = (k: string): string | undefined =>
      typeof raw[k] === 'string' && (raw[k] as string).trim() ? (raw[k] as string).trim() : undefined
    const scope = raw.scope === 'home' || raw.scope === 'other' ? raw.scope : 'all'
    const sort = raw.sort === 'time' || raw.sort === 'buzz' ? raw.sort : 'score'
    const query = {
      days: num('days'),
      school: str('school'),
      kind: str('kind'),
      scope,
      sort,
      query: str('query'),
      limit: num('limit'),
      offset: num('offset')
    } as const
    const page = service.insights(query)
    /*
     * 有待评分的就当场算一遍再查。
     *
     * 「待评」只会在两种时候出现：库刚从老版本升级上来（全库 -1），
     * 或者刚抽完一批新文章。这两种情况下按分数排序是没有意义的——
     * 全是 -1，排出来的顺序取决于插入顺序。与其让用户看到一列乱序，
     * 不如这里多花一秒算准。算完 pending 归零，下次就不会再触发。
     */
    if (page.pending > 0) {
      service.recalcInsights()
      return service.insights(query)
    }
    return page
  })

  ipcMain.handle(BENCH_IPC.benchRecalcInsights, () => service.recalcInsights())

  ipcMain.handle(BENCH_IPC.benchIdeaSave, (_event: unknown, text: unknown) =>
    service.saveIdea(String(text ?? ''))
  )
  ipcMain.handle(BENCH_IPC.benchIdeaList, () => service.ideas())
  ipcMain.handle(BENCH_IPC.benchIdeaRemove, (_event: unknown, id: unknown) =>
    service.removeIdea(Number(id))
  )

  // ---------------- 公众号后台全量导出 ----------------
  //
  // 这条链路存在的理由：免登录能列文章的路已经全断（profile_ext 回 no session、
  // homepage 参数错误、搜索引擎对公众号收录归零）。后台「超链接→选其他公众号」
  // 是官方功能，能列出任意号的完整历史。需要扫码，但只在我们这边扫一次。

  ipcMain.handle(BENCH_IPC.benchMpStatus, async () => ({
    logged: deps.mp ? await deps.mp.isLogged() : false
  }))

  ipcMain.handle(BENCH_IPC.benchMpLogin, async (event: unknown) => {
    if (!deps.mp) return { ok: false, message: '这个环境打不开登录窗口' }
    const send = progressTo(event, '公众号登录')
    send({ current: 1, total: 1, account: '', note: '等待扫码' })
    const result = await deps.mp.login()
    send({ current: 1, total: 1, account: '', note: result.message })
    return result
  })

  ipcMain.handle(BENCH_IPC.benchMpExport, async (event: unknown, options: unknown) => {
    const empty = { accounts: 0, missed: 0, articles: 0, added: 0 }
    const log = deps.log ?? ((): void => undefined)
    if (!deps.mp) return { ...empty, message: '这个环境打不开登录窗口' }
    if (!(await deps.mp.isLogged())) {
      log('导出中止：还没有登录公众号')
      return { ...empty, message: '还没登录公众号，先点「全量导出」扫一次码' }
    }

    const raw = (options ?? {}) as Record<string, unknown>
    /*
     * 每个目标带上「上次采到第几条」（begin）和「这个号的后台 fakeid」。
     *
     * begin 是这次改动的核心：appmsg 接口按条数限流（约 600 条触发、1100 条
     * 必撞，冷却 1~2 小时），上千篇的号一天采不完。没有断点的话，第二天再点
     * 又从 0 开始，额度全烧在同一批前几百条上，永远走不到后面。
     */
    type Target = { school: string; name: string; sourceId?: number; begin: number; fakeid: string }
    let targets: Target[] = Array.isArray(raw.accounts)
      ? (raw.accounts as { school?: unknown; name?: unknown }[])
          .map((x) => ({
            school: String(x?.school ?? ''),
            name: String(x?.name ?? '').trim(),
            begin: 0,
            fakeid: ''
          }))
          .filter((x) => x.name)
      : []
    if (!targets.length) {
      targets = service.mpExportTargets().map((t) => ({
        school: t.school,
        name: t.name,
        sourceId: t.id,
        begin: t.begin,
        fakeid: t.fakeid
      }))
    }
    if (!targets.length) {
      log('导出中止：库里没有登记任何公众号')
      return { ...empty, message: '库里还没有登记任何公众号' }
    }

    const total = targets.length
    log(`导出开始：共 ${total} 个号`)
    const send = progressTo(event, '公众号导出')
    let accounts = 0
    let missed = 0
    let articles = 0
    let added = 0
    /** 连着几个号一篇都没拿到。到 3 就停，别让用户守着 75 个空结果 */
    let failsInRow = 0
    /**
     * 这一轮向微信要了多少条。
     *
     * appmsg 的限流是按条数滚动的：600 条左右开始回 200013，1100 条基本必撞，
     * 之后要等 1~2 小时。所以必须自己设预算，跑满就收手——否则一个复旦就能
     * 把当天额度吃干净，剩下七十多个号一篇也拿不到，而且还要等两小时。
     */
    let used = 0
    /** 之前几轮已经采完、这轮直接跳过的号 */
    let doneBefore = 0
    /** 是不是因为额度用满才停的。要交代清楚，否则人以为跑完了 */
    let budgetOut = false
    const DAILY_BUDGET = 500
    const PER_ACCOUNT_CAP = 300
    for (const [i, t] of targets.entries()) {
      const label = `${t.school} ${t.name}`.trim()
      // begin 为 -1：上一轮已经采到底了，这一轮别再花配额
      if (t.begin < 0) {
        doneBefore += 1
        continue
      }
      const left = DAILY_BUDGET - used
      if (left <= 0) {
        budgetOut = true
        log(`本轮已向微信取 ${used} 条，用满今天的额度，先停下（等 1~2 小时再点一次）`)
        break
      }
      send({ current: i + 1, total, account: label, note: '正在取这个号' })
      let got
      try {
        got = await deps.mp.exportOne(t.school, t.name, (note) =>
          send({ current: i + 1, total, account: label, note }),
          { begin: t.begin, fakeid: t.fakeid, limit: Math.min(PER_ACCOUNT_CAP, left) }
        )
      } catch (error) {
        /*
         * 登录失效就整轮停下。
         *
         * 剩下几十个号哪怕全跑完也只会每个都回空，白等十几分钟，
         * 最后还给出一份「这些号都没有文章」的假结论。
         *
         * 这里按 name 认而不是 instanceof：mpadmin 引了 electron，
         * 直接 import 它会把 BrowserWindow 拖进这段本来能脱离 Electron 跑的逻辑里。
         */
        const authErr = error instanceof Error && error.name === 'MpAuthError'
        if (authErr) {
          log(`第 ${i + 1}/${total} 个（${label}）登录失效，整轮停：${(error as Error).message}`)
          return {
            accounts,
            missed,
            articles,
            added,
            loggedOut: true,
            message:
              `登录已过期，导到第 ${i + 1}/${total} 个号（${label}）就断了。` +
              `已经入队 ${added} 篇。重新点「登录公众号」扫一次码，会接着往下导。`
          }
        }
        /*
         * 单接口被拒：搜号还能用，列文章被挡。
         *
         * 这不是登录掉了——昨晚第 2 个号就是这么停的，人刚扫完码 4 秒，
         * 让他重扫只会再撞一次。跳过这个号继续，只有连着几个都这样才停。
         */
        const denied = error instanceof Error && error.name === 'MpApiDenied'
        const deniedRet = denied ? Number((error as { ret?: unknown }).ret ?? 0) : 0
        missed += 1
        failsInRow += 1
        log(
          `第 ${i + 1}/${total} 个（${label}）${denied ? '能搜号但列不出文章' : '出错'}：` +
            (error as Error).message.slice(0, 140)
        )
        /*
         * 200013 是微信的 freq control，不是这个号的问题。
         *
         * 这时候立刻停，一轮都别再敲：限流窗口是滚动的，每多敲一次就往后推一次，
         * 原本等半小时能好的事会变成等半天。而且登录态是好的——留着重试即可，
         * 不用重新扫码。
         */
        if (deniedRet === 200013) {
          log('后台限流（freq control），停止本轮，等冷却')
          return {
            accounts,
            missed,
            articles,
            added,
            message:
              `跑到第 ${i + 1}/${total} 个号（${label}）时微信开始限流（freq control）。` +
              `已经入队 ${added} 篇。登录态还在，不用重新扫码——` +
              '隔 30 分钟到 2 小时再点一次「全量导出」，会接着往下导。'
          }
        }
        if (denied && failsInRow >= 3) {
          log('连续三个号都「能搜不能列」，判定这个号没有列文章权限，提前结束')
          return {
            accounts,
            missed,
            articles,
            added,
            message:
              `连着 ${failsInRow} 个号都能搜到、却列不出文章。` +
              '这个扫码用的号没有「列别的号文章」的权限——' +
              '换一个平时真的在发文、后台能打开「超链接 → 选择其他公众号」的号再扫一次。' +
              `（详情：%APPDATA%\\ZhiShu\\startup.log）`
          }
        }
        if (failsInRow >= 3) {
          log('连续三个号出错，提前结束')
          return {
            accounts,
            missed,
            articles,
            added,
            message:
              `连着 ${failsInRow} 个号都报错，先停下了。详情写在日志里` +
              `（%APPDATA%\\ZhiShu\\startup.log）。`
          }
        }
        continue
      }
      // 不管采到没有，先记断点：采完的标 -1，没采完的记住停在哪
      used += got.consumed
      if (t.sourceId) {
        service.setMpCursor(t.sourceId, got.done ? -1 : got.nextBegin, got.fakeid)
      }
      const rows = got.rows
      if (!rows.length) {
        missed += 1
        failsInRow += 1
        log(`第 ${i + 1}/${total} 个（${label}）一篇也没拿到`)
        if (failsInRow >= 3) {
          log('连续三个号都是空的，判定通道不通，提前结束')
          return {
            accounts,
            missed,
            articles,
            added,
            message:
              `连着 ${failsInRow} 个号都没拿到文章，多半是登录态或后台接口不对，先停下了。` +
              `详情写在日志里（%APPDATA%\\ZhiShu\\startup.log）。`
          }
        }
        continue
      }
      failsInRow = 0
      accounts += 1
      articles += rows.length
      // 一个号的几千条一次性入库：逐条自动提交会让 SQLite 每条都 fsync 一次
      const fresh = service.importExported(rows)
      added += fresh
      log(
        `第 ${i + 1}/${total} 个（${label}）拿到 ${rows.length} 篇` +
          `（本轮取 ${got.consumed} 条，${got.done ? '已到底' : '未完'}），新入队 ${fresh} 篇`
      )
      send({ current: i + 1, total, account: label, note: `已入队 ${added} 篇` })
    }

    const parts = [`导了 ${accounts} 个号，拿到 ${articles} 篇文章`]
    parts.push(added ? `新入队 ${added} 篇，点「跑完队列」采正文` : '这些文章库里都已经有了')
    if (missed) parts.push(`${missed} 个号没搜到`)
    if (used) parts.push(`本轮向微信取了 ${used} 条`)
    if (doneBefore) parts.push(`${doneBefore} 个号之前已采完`)
    /*
     * 额度用满要单独说。
     *
     * 微信这个接口是按条数限流的（600 条左右开始拦），所以「没采完」是常态，
     * 不是出错。不交代清楚，人会以为全部跑完了、或者以为软件坏了。
     */
    if (budgetOut) {
      parts.push('今天的额度用完了，隔 1~2 小时再点一次「全量导出」，会接着往下采')
    }
    log(`导出结束：${parts.join('；')}`)
    return { accounts, missed, articles, added, message: parts.join('；') }
  })
}
