/**
 * 跨校对标库的编排层。
 *
 * 只做三件事：把链接入队、把队里的抓下来、把抓到的抽成字段。
 * 具体的 SQL 在 dao，具体的抓取在 fetcher，具体的提示词在 extractor。
 *
 * 有个刻意的取舍：抓取和抽取都串行跑。并行能把 20 篇从 2 分钟压到 30 秒，
 * 但公众号页面对同一 IP 的并发很敏感，一旦触发验证，整批都拿不到正文。
 * 慢一点换稳定，对学生会在群里等一会儿这件事，是值得的。
 */

import type { DatabaseSync } from 'node:sqlite'
import type {
  BenchArticleDetail,
  BenchArticleFilter,
  BenchArticleInfo,
  BenchBrief,
  BenchDiscoverResult,
  BenchExtractResult,
  BenchFetchResult,
  BenchHarvestStatus,
  BenchIdeaInfo,
  BenchImportResult,
  BenchInsightFilter,
  BenchInsightPage,
  BenchProspectInfo,
  BenchRecalcResult,
  BenchSchoolInfo,
  BenchAuditResult,
  BenchSuspiciousActivity,
  BenchSourceCategory,
  BenchSourceInfo,
  BenchStats
} from '../../../shared/benchmark'
import { articleUrlKey } from '../../../shared/benchmark'
import {
  HOME_SCHOOL,
  KNOWN_ACCOUNTS,
  SHANGHAI_SCHOOLS,
  belongsToSchool,
  candidateAccounts,
  findSchool,
  mergeAccounts
} from '../../../shared/schools'
import type { AiConfigInput } from '../../../shared/types'
import type { SettingsStore } from '../../store/settings'
import * as dao from '../../db/dao/benchmarkDao'
import { composeBrief } from './brief'
import { buildReportHtml } from './report'
import { extractByRules, offTopicReason } from './rule-extract'
import { importLinkText } from './import-links'
import { fetchArticle } from './fetcher'
import { VERIFY_BLOCKED } from './page'
import { extractActivity } from './extractor'
import { discoverSchool, DEFAULT_ACCOUNT_LIMIT } from './discover'
import type { DiscoverProgress } from './discover'
import { deepCollectSchool } from './discover-sogou'
import type { DeepProgress } from './discover-sogou'
import { readSeeds } from './seeds'
// 别名：本类已有同名的薄封装方法，直接 import 会撞名
import {
  listInsights as queryInsights,
  recalcInsights as recalcAllInsights,
  saveIdea as insertIdea,
  listIdeas as queryIdeas,
  removeIdea as deleteIdea
} from './insightService'
import { bizFromUrl, expandPendingAlbums, mineAlbums as mineAlbumsFromArticles } from './album'
import type { AlbumMineProgress, AlbumMineResult } from './album'

/** 抓取一篇的最长等待：超过就当这次没拿到，下次重试 */
const FETCH_TIMEOUT_MS = 15000

/** 两篇之间的间隔。微信对同一出口 IP 的连续访问有阈值，抓得太密会整批被挡 */
const GAP_MIN_MS = 2500
const GAP_MAX_MS = 5500

/** 连续几次撞验证就停手，免得把整个队列刷成失败 */
const VERIFY_BREAKER = 3

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class BenchmarkService {
  private fetching = false
  private extracting = false

  /** 后台补数据的定时器。null = 没在跑 */
  private harvestTimer: NodeJS.Timeout | null = null
  /** 后台正握着采集锁。前台要动手时等它放 */
  private harvestActive = false
  private harvestStopped = false
  /** 撞验证后的冷却截止（毫秒时间戳） */
  private harvestCooldownUntil = 0
  private harvestFetched = 0
  private harvestNote = ''

  constructor(
    private readonly db: DatabaseSync,
    private readonly settings: SettingsStore
  ) {
    // 内置名单只在缺项时补，不会覆盖用户改过的本校或开关
    dao.seedSchools(this.db, SHANGHAI_SCHOOLS, HOME_SCHOOL, KNOWN_ACCOUNTS)
  }

  // ---------------- 源 ----------------

  sources(): BenchSourceInfo[] {
    return dao.listSources(this.db)
  }

  // ---------------- 灵感库 ----------------

  /**
   * 评分列表 / 按想法检索。
   *
   * 转调 insightService，不在这里写排序：那边是纯本地计算，
   * 和抓取、抽取没有关系，混进这个大文件只会让后来的人找不到。
   */
  insights(filter: BenchInsightFilter): BenchInsightPage {
    return queryInsights(this.db, filter)
  }

  recalcInsights(): BenchRecalcResult {
    return recalcAllInsights(this.db)
  }

  saveIdea(text: string): number {
    return insertIdea(this.db, text)
  }

  ideas(): BenchIdeaInfo[] {
    return queryIdeas(this.db)
  }

  removeIdea(id: number): boolean {
    return deleteIdea(this.db, id)
  }

  addSource(input: { ghId?: string; name: string; school: string; category?: BenchSourceCategory }): number {
    if (!input.name.trim()) throw new Error('公众号名称不能为空')
    return dao.upsertSource(this.db, {
      ghId: input.ghId?.trim(),
      name: input.name.trim(),
      school: input.school.trim(),
      category: input.category ?? 'student_union'
    })
  }

  toggleSource(id: number, enabled: boolean): void {
    dao.setSourceEnabled(this.db, id, enabled)
  }

  removeSource(id: number): void {
    dao.removeSource(this.db, id)
  }

  schools(): string[] {
    return dao.listSchools(this.db)
  }

  kinds(): string[] {
    return dao.listKinds(this.db)
  }

  // ---------------- 文章 ----------------

  /**
   * 批量入队。接受整段文本：一行一个链接、从聊天记录里连文字一起粘，
   * 或者 wechatDownload 这类工具导出的 CSV / xlsx 整份内容。
   *
   * 表里带的标题、时间、公众号名会一起落库，公众号名还会顺手建源。
   * 这样正文还没抓的时候，列表已经能看出「哪个号、多少篇、什么时候发的」，
   * 学校的卡片也能立刻算进篇数——不用先采一遍才知道导进来了什么。
   *
   * school 是用户在这批导入里选的学校。导出的表通常只有号名（「XX大学学生会」），
   * 校名靠猜，猜不中就让这一格空着；用户选了就以他选的为准。
   */
  importLinks(raw: string, school = ''): BenchImportResult {
    return importLinkText(this.db, raw, school)
  }

  articles(filter: BenchArticleFilter): BenchArticleInfo[] {
    return dao.listArticles(this.db, filter)
  }

  article(id: number): BenchArticleDetail | null {
    const row = dao.getArticle(this.db, id)
    if (!row) return null
    return { ...row, activity: dao.getActivity(this.db, id) }
  }

  stats(): BenchStats {
    return dao.stats(this.db)
  }

  /**
   * 生成简报。
   *
   * 筛选条件直接复用列表那套，所以「界面上看到什么，简报里就是什么」——
   * 老师问的时候不用重新组织口径，眼前这一屏就是答案。
   */
  brief(filter: BenchArticleFilter): BenchBrief {
    const items = dao.briefRows(this.db, filter)
    const label = this.describeFilter(filter)
    return composeBrief(items, label, new Date())
  }

  /**
   * HTML 版报告。
   *
   * 与 brief 走同一个筛选、同一份数据，只是换一种排法——不存在「简报和报告数字对不上」的可能，
   * 因为它们本来就是同一次计算的两个出口。
   */
  report(filter: BenchArticleFilter): string {
    return buildReportHtml(this.brief(filter))
  }

  private describeFilter(filter: BenchArticleFilter): string {
    const parts: string[] = []
    if (filter.from) parts.push('近一年')
    if (filter.school) parts.push(filter.school)
    if (filter.kind) parts.push(filter.kind)
    if (filter.keyword) parts.push(`“${filter.keyword}”`)
    return parts.length ? parts.join(' · ') : '全部活动'
  }

  // ---------------- 学校与发现 ----------------

  /**
   * 可选学校清单。
   *
   * candidates 给的是「打算怎么搜」，不是「已知有哪些号」——界面上必须分开说。
   */
  schoolList(): BenchSchoolInfo[] {
    return dao.listSchoolInfos(this.db, (name, known) =>
      mergeAccounts(known, candidateAccounts(findSchool(name)))
    )
  }

  toggleSchool(name: string, enabled: boolean): void {
    dao.setSchoolEnabled(this.db, name, enabled)
  }

  setHomeSchool(name: string): void {
    if (!name.trim()) throw new Error('学校名不能为空')
    dao.setHomeSchool(this.db, name)
  }

  candidates(name: string): string[] {
    return mergeAccounts(dao.knownAccountsOf(this.db, name), candidateAccounts(findSchool(name)))
  }

  /**
   * 按学校去搜文章。
   *
   * 这个方法会跑几十秒：每个账号之间要停三五秒，不然会立刻触发限流。
   * 所以它接受一个进度回调，界面据此显示「第几个、在搜谁」，
   * 而不是让人对着一个转圈的按钮猜是不是卡死了。
   */
  async discover(
    name: string,
    accounts?: string[],
    onProgress?: (p: DiscoverProgress) => void
  ): Promise<BenchDiscoverResult> {
    return discoverSchool(this.db, {
      school: name,
      accounts,
      limit: accounts?.length ?? DEFAULT_ACCOUNT_LIMIT,
      onProgress
    })
  }

  prospects(school?: string): BenchProspectInfo[] {
    return dao.listProspects(this.db, school)
  }

  /**
   * 深度采集：走搜狗，一个号翻到底，正文当场入库。
   *
   * 和 discover 的分工要分清：
   * - discover 走百度，快、省、只负责把链接找回来，正文留到后面批量跑；
   * - 这里走搜狗，慢（每篇开一次浏览器），但采完就能直接用，不用再点第二次。
   *
   * 两条通道存在的理由不是「哪个更好」，而是两套索引各不相同：
   * 百度收了的搜狗未必收，反之亦然，并集才接近「这个号发过什么」。
   */
  async deepCollect(
    name: string,
    options: { accounts?: string[]; limit?: number; perAccount?: number } = {},
    onProgress?: (p: DeepProgress) => void
  ): Promise<BenchDiscoverResult & { fetched: number }> {
    if (this.fetching) throw new Error('正在采正文，等这一轮跑完再开始')
    this.fetching = true
    try {
      return await deepCollectSchool(this.db, {
        school: name,
        accounts: options.accounts,
        limit: options.limit,
        perAccount: options.perAccount,
        onProgress
      })
    } finally {
      this.fetching = false
    }
  }

  /**
   * 合集采集。
   *
   * 说清楚它是什么：百度、搜狗、公众号历史页都已经不通（原因写在 album.ts 顶部），
   * 唯一还能真联网拿到新文章的地方是 appmsgalbum——拿已有文章当探针，从里面挖出
   * album_id，再把整本合集的条目入队。只有挂了合集的号才有得挖，所以它补的是
   * 「系列报道」，不是「某个号的全部历史」。这一点必须在界面上写明白，
   * 否则用户会以为点了就能把这个号扒空。
   */
  async mineAlbums(
    options: { school?: string; maxSources?: number; maxPages?: number; rescanDays?: number } = {},
    onProgress?: (p: AlbumMineProgress) => void
  ): Promise<AlbumMineResult> {
    if (this.fetching) throw new Error('正在采正文，等这一轮跑完再开始')
    this.fetching = true
    try {
      const mined = await mineAlbumsFromArticles(this.db, { ...options, onProgress })
      // 探针挖出来的合集 mineAlbums 已经就地展开了；这里补的是另一批：
      // 采正文时顺手撞见、记在账上但一直没人去读的那些。
      // 不补这一下，用户点「抓合集」会发现队列没怎么变长，像是按钮坏了。
      const pending = await expandPendingAlbums(this.db, {
        maxAlbums: 5,
        onProgress: (p) => onProgress?.({ current: p.current, total: p.total, account: p.account, note: p.note })
      })
      if (!pending.added) return mined
      return {
        ...mined,
        added: mined.added + pending.added,
        duplicated: mined.duplicated + pending.duplicated,
        albumsRead: mined.albumsRead + pending.albums,
        message: `${mined.message}另外把之前采集时发现的 ${pending.albums} 本合集也读了，新入队 ${pending.added} 篇。`
      }
    } finally {
      this.fetching = false
    }
  }

  /**
   * 把「公众号后台导出」拿到的文章列表入库。
   *
   * 这里只入队、不采集：后台接口只返回标题、链接、发布时间，没有正文。
   * 正文照旧由「跑完队列」渲染采集，走的是同一套解析和抽取，不另起一条路。
   *
   * 为什么要包事务：一次导出动辄几千上万条，逐条自动提交的话，
   * SQLite 每条都要 fsync 一次，几分钟都写不完。包起来是一秒钟的事。
   */
  importExported(
    rows: {
      urlKey: string
      url: string
      title: string
      publishedAt: string | null
      school: string
      account: string
    }[]
  ): number {
    let added = 0
    this.db.exec('BEGIN')
    try {
      for (const r of rows) {
        const sourceName = r.account || r.school
        if (!sourceName) continue
        const sourceId = dao.ensureSourceByName(this.db, sourceName, r.school) ?? null
        const ok = dao.enqueueArticle(this.db, {
          urlKey: r.urlKey,
          url: r.url,
          sourceId,
          hintSchool: r.school,
          title: r.title,
          publishedAt: r.publishedAt
        })
        if (ok) added += 1
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return added
  }

  /**
   * 导出目标：库里已登记的全部源。
   *
   * 按「这个号现在有几篇」从少到多排。导出是几十个号、上千次请求的活，
   * 中途撞限流或者登录态提前作废都很正常；真断了，先进来的应该是
   * 一篇都没有的那几个号，而不是复旦那十几个已经采满的。排序在这里做，
   * 比让界面去排更可靠——界面拿到的是分好组的列表，再排就丢了这层意思。
   */
  mpExportTargets(): { id: number; school: string; name: string; begin: number; fakeid: string }[] {
    return dao
      .listSources(this.db)
      .filter((s) => s.name.trim())
      .sort((a, b) => a.articleCount - b.articleCount || a.name.localeCompare(b.name))
      .map((s) => {
        const cur = dao.getMpCursor(this.db, s.id)
        return {
          id: s.id,
          school: s.school || '',
          name: s.name,
          begin: cur.begin,
          fakeid: cur.fakeid
        }
      })
  }

  /**
   * 记下某个号采到哪儿了。
   *
   * -1 是哨兵：这个号的历史已经采完，下一轮别再碰它——配额要留给还没铺完的号。
   * 所以这里不能拒绝负数。
   */
  setMpCursor(sourceId: number, begin: number, fakeid?: string): void {
    if (!Number.isFinite(begin)) return
    dao.setMpCursor(this.db, sourceId, Math.floor(begin), fakeid)
  }

  /**
   * 数据体检：挑出归属不明的公众号。
   *
   * 不自动清理。机器只知道「这个号没被归到任何一所已知学校」，
   * 而「华东师大二附中」这类附属中学、以及「青春SUES」这种纯英文简称，
   * 都可能是正经号。列出来让人看，比替人做决定安全。
   */
  audit(): BenchAuditResult {
    const allowed = this.schoolList().map((s) => s.name)
    const suspicious = dao.auditSources(this.db, allowed)
    return {
      suspicious,
      articleCount: suspicious.reduce((n, s) => n + s.articleCount, 0),
      offTopic: this.auditActivities()
    }
  }

  /**
   * 按现在的词表复查已入库的活动。
   *
   * 只查不删：库里的判定是抽取当时做的，规则后来才变严。自动重判等于没打招呼
   * 就动用户的数据，而且规则也会误伤——「优秀毕业生分享会」和
   * 「优秀毕业生胡豆豆」只差几个字，机器分不清的地方要留给人看。
   */
  private auditActivities(): BenchSuspiciousActivity[] {
    return dao
      .listActivityTitles(this.db)
      .map((row) => ({ row, reason: offTopicReason(row.title) }))
      .filter((x): x is { row: (typeof x)['row']; reason: string } => !!x.reason)
      .map((x) => ({
        articleId: x.row.articleId,
        title: x.row.title,
        school: x.row.school,
        kind: x.row.kind,
        reason: x.reason
      }))
  }

  purgeSources(ids: number[]): { articles: number; sources: number } {
    return dao.purgeSources(this.db, ids)
  }

  markNotActivity(articleId: number): boolean {
    return dao.markNotActivity(this.db, articleId)
  }

  markNotActivityMany(articleIds: number[]): number {
    return dao.markNotActivityMany(this.db, articleIds)
  }

  setSourceSchool(id: number, school: string): boolean {
    const name = school.trim()
    // 只认清单里的学校名：随手敲个错别字，这篇文章就再也不会出现在任何学校的筛选里
    if (name && !this.schoolList().some((s) => s.name === name)) return false
    return dao.setSourceSchool(this.db, id, name)
  }

  /**
   * 导入随安装包带来的样本链接。
   *
   * 为什么要有这个：新装一份软件，库是空的。要想看到东西，先得自己去搜链接，
   * 而搜索有配额。带一批已知能用的链接，装上就能看见「兄弟高校到底在干什么」，
   * 这件事决定了别人会不会继续用下去。
   */
  seedImport(school?: string): BenchImportResult {
    const seeds = readSeeds().filter((s) => !school || s.school === school)
    let accepted = 0
    let duplicated = 0
    let invalid = 0
    for (const seed of seeds) {
      const key = articleUrlKey(seed.url)
      if (!key) {
        invalid += 1
        continue
      }
      const added = dao.enqueueArticle(this.db, {
        urlKey: key,
        url: seed.url,
        sourceId: null,
        hintSchool: seed.school
      })
      if (added) accepted += 1
      else duplicated += 1
    }
    return { accepted, duplicated, invalid, accounts: 0 }
  }

  /** 本校同类活动：给一个外校做法，配几条本校的做法，才能比 */
  homeCompare(articleId: number): BenchArticleDetail[] {
    return dao
      .homePeerArticleIds(this.db, articleId)
      .map((id) => this.article(id))
      .filter((x): x is BenchArticleDetail => !!x)
  }

  // ---------------- 抓取 ----------------

  /**
   * 采正文。
   *
   * onProgress 是给界面用的：一批 20 篇要跑一两分钟，没有进度条的话
   * 用户只能对着一个转圈的按钮猜是不是卡死了。
   */
  async runFetch(limit = 20, onProgress?: (p: DiscoverProgress) => void): Promise<BenchFetchResult> {
    // 后台恰好正在采一篇：等它采完再接手，而不是直接抛「采集正在进行中」。
    // 后台一篇最多十几秒，用户点了按钮却被告知「有人正在用」，那种感觉像是软件坏了。
    await this.waitHarvestIdle()
    return this.fetchBatch(limit, onProgress)
  }

  private async fetchBatch(
    limit: number,
    onProgress?: (p: DiscoverProgress) => void,
    /**
     * 这一批最多展开几本新发现的合集。
     *
     * 手动点「跑完队列」用 2：用户就在等，多补一点是好事。
     * 后台用 1：它每十几秒就跑一次，一次铺开两本会让请求量悄悄翻倍，
     * 而用户并不知道自己在被采——后台的规矩是「慢，但别停」。
     */
    expandLimit = 2
  ): Promise<BenchFetchResult> {
    if (this.fetching) throw new Error('采集正在进行中')
    this.fetching = true
    const result: BenchFetchResult = {
      fetched: 0,
      imageOnly: 0,
      deleted: 0,
      unreachable: 0,
      blocked: false,
      enqueued: 0,
      activities: 0
    }
    // 这一批统一用一份配置。每篇都去读一遍设置，等于每篇都开一次文件——
    // 而且用户中途改配置时，同一批里会出现前后两种判定标准。
    const cfg = await this.aiConfig().catch(() => null)
    let blockedStreak = 0
    // 这批开始前库里已知的合集。登记时拿来判断「这本是新遇见的」，
    // 只有新遇见的才值得当场展开——已经展开过的再拉一遍纯属浪费。
    const knownAlbums = dao.knownAlbumKeys(this.db)
    let freshAlbums = 0
    try {
      // 把挂了一阵的「打不开」放回队列再取。
      // 不做这一步的话，unreachable 就是终态——界面上写着「过一阵会自动重试」，
      // 实际上永远不会重试，那句提示是假的；「跑完队列」也永远清不掉它们。
      dao.resetUnreachable(this.db)
      const queue = dao.pendingArticles(this.db, Math.min(Math.max(limit, 1), 200))

      /**
       * 两路并行。
       *
       * 原来一篇一篇串着跑：每篇 2.5–5.5 秒间隔 + 一两秒渲染，一千篇要一个半小时，
       * 用户看着进度条一小时挪一点，说「采集很慢」完全合理。
       *
       * 提速不能靠压短间隔——那是绕过微信的限流阈值，撞一次验证就要歇二十分钟，
       * 得不偿失。改成两路各按原来的节奏走：一个窗口在等网络，另一个正好在解析，
       * 空档互相填上，吞吐翻倍而单条请求的频率没变。
       *
       * 为什么停在两路：本机只有一个出口 IP，四路同时敲微信，
       * 和「同一个访客每秒点开四篇」没区别，那是主动去要验证码。
       */
      const WORKERS = 2
      let nextIndex = 0
      let done = 0
      let stop = false

      const worker = async (): Promise<void> => {
        let seen = 0
        for (;;) {
          if (stop) return
          const i = nextIndex++
          if (i >= queue.length) return
          const item = queue[i]
          // 每路自己数：第一轮不等（两路同时起跑），之后各自按间隔走。
          // 两路共用一个计数器会让它们同步醒、同步发，等于没并行。
          if (seen++ > 0) await sleep(GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS))
          if (stop) return
          done += 1
          onProgress?.({
            current: done,
            total: queue.length,
            // 这一批还没采到正文，标题未知。显示学校比显示链接尾段有用得多
            // ——「mp.weixin.qq.com/s?__biz=MzA5...」对谁都没有意义。
            account: item.hintSchool,
            note: ''
          })
          const outcome = await fetchArticle(item.url, { timeoutMs: FETCH_TIMEOUT_MS })
          const sourceId =
            outcome.status === 'ok'
              ? dao.ensureSourceByName(this.db, outcome.author, item.hintSchool) ?? undefined
              : undefined

          // 这个号到底是不是这所学校的？
          //
          // 判错一次代价极大：某个考研机构的号被挂到「复旦大学」名下之后，
          // 它文末的往期链接会把整个机构的历史推文一篇篇拉回来（实测 395 条还没拉完），
          // 队列永远清不完，而界面上看到的是「文章很多、点开全是招生软文」。
          // 所以「顺着链接往外滚」只对认得出来的校园号做；认不出来的就只采这一篇，
          // 不让它繁殖。学校为空的（用户手动导入的链接）不设限，那是人自己挑的。
          const guessed = outcome.author || item.sourceName
          const onCampus = item.hintSchool
            ? guessed
              ? belongsToSchool(guessed, item.hintSchool)
              : true
            : true

          // 先接住合集，再看正文成不成。
          // 这两件事必须分开：原文已删除、正文是纯图片，页面照样把合集标签渲染出来，
          // 那本合集是真实存在、能拉到整本文章的。跟着正文一起丢掉，等于白丢了最值钱的线索。
          if (onCampus && outcome.albums?.length) {
            // 有些合集标签只写 album_id 不写 __biz，用本文自己的 biz 兜底——
            // 合集是挂在号上的，本文所属号就是合集所属号，这个推断在实测里没出过错。
            const fallbackBiz = bizFromUrl(item.url)
            for (const ref of outcome.albums) {
              const biz = ref.biz || fallbackBiz
              if (!biz) continue
              const key = `${biz}:${ref.albumId}`
              const isNew = !knownAlbums.has(key)
              dao.noteAlbumRef(this.db, {
                biz,
                albumId: ref.albumId,
                title: ref.title,
                sourceId: sourceId ?? null,
                school: item.hintSchool
              })
              if (isNew) {
                knownAlbums.add(key)
                freshAlbums += 1
              }
            }
          }

          // 文末的往期链接：同号的其他文章，比合集普遍得多。
          //
          // 这是目前唯一能把量做起来的路。合集只覆盖「作者建过合集」的号，
          // 而几乎每篇文末都有「往期回顾」「推荐阅读」。一个号的历史文章，
          // 往往就摊在它自己每篇推文的尾部——顺着爬，一个小种子能长成整年。
          //
          // 代价只有一个：队列会变长。但库是本地 SQLite，攒几万条也不要紧，
          // 真正的问题是「能看到的文章太少」，这里宁可多不可少。
          if (onCampus && outcome.articles?.length) {
            for (const ref of outcome.articles) {
              const added = dao.enqueueArticle(this.db, {
                urlKey: ref.key,
                url: ref.url,
                sourceId: sourceId ?? null,
                hintSchool: item.hintSchool
              })
              if (added) result.enqueued = (result.enqueued ?? 0) + 1
            }
          }

          if (outcome.status === 'ok') {
            dao.markFetched(this.db, item.id, {
              title: outcome.title,
              author: outcome.author,
              publishedAt: outcome.publishedAt,
              body: outcome.body,
              sourceId
            })
            // 抓到真名了，记下来。下次找这所学校就不用再赌名字对不对。
            //
            // 但必须确认这个号确实属于这所学校：从「上海科技大学」的搜索里，
            // 一样能搜出「北京科技大学」的文章。旧版只排除「猜出了别的学校」的情况，
            // 而「东林林院团委」「上海市建青实验学校」这种猜不出校名的号就被放行了，
            // 于是被错记到华东师大、华理名下，之后每一轮都去采它们的稿子。
            // 现在改成「号名里必须带这所学校的名字（含简称）才记」，认不出就不记。
            if (outcome.author && item.hintSchool && belongsToSchool(outcome.author, item.hintSchool)) {
              dao.rememberAccount(this.db, item.hintSchool, outcome.author)
            }
            if (outcome.imageOnly) {
              dao.markSkipped(this.db, item.id, outcome.error)
              result.imageOnly += 1
            } else {
              result.fetched += 1
              // 采到就抽。
              //
              // 这一步原来要用户再点一次「抽取」，而在积压三百篇的时候，
              // 「跑完队列」的 25 分钟全花在网络上了，抽取一步都轮不到——
              // 库里攒着几百篇正文、活动却只有几十条，看上去就是「抓了个寂寞」。
              // 规则抽取是纯本地的，一篇不到一毫秒，没有任何理由等。
              const mark = await this.extractOne(
                item.id,
                { title: outcome.title, body: outcome.body, publishedAt: outcome.publishedAt },
                cfg
              )
              if (mark === 'activity') result.activities = (result.activities ?? 0) + 1
            }
            blockedStreak = 0
          } else {
            dao.markFetchFailed(
              this.db,
              item.id,
              outcome.status === 'deleted' ? 'deleted' : 'unreachable',
              outcome.error
            )
            if (outcome.status === 'deleted') {
              result.deleted += 1
              blockedStreak = 0
            } else {
              result.unreachable += 1
              if (outcome.error === VERIFY_BLOCKED) {
                blockedStreak += 1
                if (blockedStreak >= VERIFY_BREAKER) {
                  // 剩下的没动，保持 new 状态，等会儿还能接着抓。
                  // stop 而不是 break：另一条路还在跑，得让它也停
                  result.blocked = true
                  stop = true
                  return
                }
              }
            }
          }
        }
      }

      await Promise.all(Array.from({ length: WORKERS }, () => worker()))

      // 这一批里撞见了新合集，当场把它拉回来。
      //
      // 这是「越抓越多」的关键一步：不展开的话，「发现合集」和「拿到文章」
      // 之间永远隔着一个按钮，客户点完「跑完队列」还是得再点「抓合集」再点一次。
      // 放在这一批结束之后（而不是每篇之后）是为了让它有明确的节奏：
      // 采 15 篇 → 补一批线索 → 继续采。一轮两本，不会把网络拖成串行。
      //
      // 被微信拦下时不展开：这时候连正文都拿不到，再去请求合集接口只会让冷却更久。
      if (freshAlbums > 0 && !result.blocked) {
        const expand = await expandPendingAlbums(this.db, {
          maxAlbums: expandLimit,
          onProgress: (p) => onProgress?.({ current: p.current, total: p.total, account: p.account, note: p.note })
        })
        result.enqueued = (result.enqueued ?? 0) + expand.added
      }
      return result
    } finally {
      this.fetching = false
    }
  }

  // ---------------- 后台补数据 ----------------

  /**
   * 后台自动补数据。
   *
   * 为什么要有它：队列里躺着一千篇的时候，「跑完队列」一次只推 25 分钟，
   * 用户要守着点八次，还得每次都回到这个页面。这件事机器自己能干，不该让人干。
   *
   * 节奏刻意放慢（每篇隔 9–17 秒，比手动那一档慢一倍）：
   * 后台跑的时候用户还在用别的模块，不能把带宽吃满，也不能把微信的阈值踩死。
   * 按这个节奏一小时一百多篇，一千篇挂一晚上就差不多了。
   *
   * 关掉窗口就停（定时器 unref + 主进程退出），下次打开接着采——
   * 队列的进度在库里，不需要「上次采到哪儿」这种额外状态。
   */
  startHarvest(delayMs = 90_000): void {
    this.harvestStopped = false
    if (this.harvestActive) return
    this.scheduleHarvest(delayMs)
  }

  stopHarvest(): void {
    this.harvestStopped = true
    if (this.harvestTimer) {
      clearTimeout(this.harvestTimer)
      this.harvestTimer = null
    }
  }

  harvestStatus(): BenchHarvestStatus {
    return {
      running: !this.harvestStopped && (this.harvestTimer !== null || this.harvestActive),
      fetched: this.harvestFetched,
      note: this.harvestNote,
      cooldownUntil: this.harvestCooldownUntil
    }
  }

  private scheduleHarvest(delayMs: number): void {
    if (this.harvestStopped) return
    if (this.harvestTimer) clearTimeout(this.harvestTimer)
    const timer = setTimeout(() => {
      this.harvestTimer = null
      void this.harvestTick()
    }, Math.max(delayMs, 1000))
    // 定时器不该拖住进程退出。关窗口就该停，这是承诺给用户的行为
    if (typeof timer.unref === 'function') timer.unref()
    this.harvestTimer = timer
  }

  /** 后台握着锁时，前台等它放手。等不到就照常往下走，让 fetchBatch 自己抛 */
  private async waitHarvestIdle(timeoutMs = 40_000): Promise<void> {
    const started = Date.now()
    while (this.harvestActive && Date.now() - started < timeoutMs) await sleep(400)
  }

  private async harvestTick(): Promise<void> {
    if (this.harvestStopped) return
    try {
      const settings = await this.settings.get()
      if (!settings.benchAutoHarvest) {
        this.harvestNote = '后台补数据已关闭'
        this.scheduleHarvest(5 * 60_000)
        return
      }
      // 用户手动在采 / 在抽，让路。硬挤进去只会两边都报「正在运行」
      if (this.fetching || this.extracting) {
        this.scheduleHarvest(20_000)
        return
      }
      const now = Date.now()
      if (now < this.harvestCooldownUntil) {
        this.scheduleHarvest(this.harvestCooldownUntil - now)
        return
      }

      const stats = dao.stats(this.db)
      // 队列空了不代表没事做：正文可能采回来一大堆、一场活动都没抽。
      const nothingToFetch = stats.pending <= 0 && stats.unreachable <= 0
      if (nothingToFetch && stats.unparsed <= 0) {
        this.harvestNote = '队列已清空'
        this.scheduleHarvest(10 * 60_000)
        return
      }

      // 存量补抽：正文早就采回来了，只是躺着没变成活动。
      //
      // 这是上一版最要命的缺口——后台只采不抽，实测库里攒了 1888 篇正文、
      // 活动只有 49 条。用户看到的「文章 2000 篇、活动几十场」就是这么来的，
      // 他完全有理由以为软件抓不到东西。
      //
      // 规则抽取是纯本地的，一轮几十篇也就几十毫秒；配了模型就收敛到个位数，
      // 否则后台会一直卡在等模型回来，采集反而停了。
      if (stats.unparsed > 0) {
        const batch = (await this.aiConfig().catch(() => null)) ? 3 : 60
        try {
          const r = await this.runExtract(batch)
          const left = dao.stats(this.db).unparsed
          this.harvestNote = left
            ? `补抽了 ${r.activities} 场活动，还剩 ${left} 篇正文待抽`
            : `存量正文已全部抽完，这轮补出 ${r.activities} 场活动`
        } catch {
          /* 抽不动不影响采集本身 */
        }
      }

      if (nothingToFetch) {
        if (stats.unparsed <= 0) this.harvestNote = '队列已清空'
        this.scheduleHarvest(9_000 + Math.random() * 8_000)
        return
      }

      this.harvestActive = true
      let blocked = false
      try {
        const r = await this.fetchBatch(1, undefined, 1)
        this.harvestFetched += r.fetched
        blocked = r.blocked
        this.harvestNote = blocked
          ? '撞上微信验证，先歇一会儿'
          : r.enqueued
            ? `顺手又补了 ${r.enqueued} 篇待采`
            : `已采 ${this.harvestFetched} 篇`
      } finally {
        this.harvestActive = false
      }

      if (blocked) {
        // 后台撞验证的代价比手动大：没人看着，会一直撞下去。歇够 20 分钟再试
        this.harvestCooldownUntil = Date.now() + 20 * 60_000
        this.scheduleHarvest(20 * 60_000)
        return
      }
      this.scheduleHarvest(9_000 + Math.random() * 8_000)
    } catch (error) {
      this.harvestNote = (error instanceof Error ? error.message : String(error)).slice(0, 60)
      this.scheduleHarvest(60_000)
    }
  }

  // ---------------- 抽取 ----------------

  /**
   * 抽一篇，入库。
   *
   * 采集和「抽取」按钮共用这一处，不是为了让代码短，是为了让两条路给出同一个答案。
   * 原来只有 runExtract 会抽取，采集采完就把正文撂在那儿；两套判定各走各的，
   * 迟早会变成「手动抽是活动、自动抽不是」这种谁也说不清的事。
   *
   * cfg 为 null 就走规则。规则是纯本地计算，几毫秒，所以可以每采一篇就跑一次；
   * 配了模型才会走网络，那一步慢，但仍然值得——它认得出「【现场】成功召开…大会」
   * 这种规则词表看不出来的活动。
   */
  private async extractOne(
    articleId: number,
    input: { title: string; body: string; publishedAt: string | null },
    cfg: (AiConfigInput & { ourContext: string }) | null
  ): Promise<'activity' | 'skipped' | 'failed'> {
    try {
      const extracted = cfg
        ? await extractActivity(cfg, { title: input.title, body: input.body }, cfg.ourContext)
        : extractByRules({
            title: input.title,
            body: input.body,
            publishedAt: input.publishedAt
          })
      if (!extracted.isActivity) {
        dao.markSkipped(this.db, articleId)
        return 'skipped'
      }
      dao.upsertActivity(this.db, articleId, {
        kind: extracted.kind,
        organizer: extracted.organizer,
        startAt: extracted.startAt,
        endAt: extracted.endAt,
        weekNo: extracted.weekNo,
        location: extracted.location,
        audience: extracted.audience,
        orgForm: extracted.orgForm,
        joinMethod: extracted.joinMethod,
        coOrganizer: extracted.coOrganizer,
        duration: extracted.duration,
        scale: extracted.scale,
        promoChannels: extracted.promoChannels,
        agenda: extracted.agenda,
        highlights: extracted.highlights,
        isSecondNotice: extracted.isSecondNotice,
        noticeKind: extracted.noticeKind,
        migrationFit: extracted.migrationFit,
        migrationNote: extracted.migrationNote,
        confidence: extracted.confidence,
        model: cfg ? cfg.model : 'rule'
      })
      return 'activity'
    } catch (error) {
      dao.markExtractFailed(
        this.db,
        articleId,
        error instanceof Error ? error.message : String(error)
      )
      return 'failed'
    }
  }

  async runExtract(limit = 20, onProgress?: (p: DiscoverProgress) => void): Promise<BenchExtractResult> {
    if (this.extracting) throw new Error('抽取正在进行中')
    // 没配模型不代表不能抽：退回规则抽取，至少把类型、时间、地点填上。
    // 直接抛错会让人卡在「必须先配 key」这一步，而那和「能不能看到东西」是两件事。
    const cfg = await this.aiConfig().catch(() => null)
    this.extracting = true
    const result: BenchExtractResult = {
      mode: cfg ? 'llm' : 'rule',
      activities: 0,
      skipped: 0,
      failed: 0
    }
    try {
      const queue = dao.pendingExtract(this.db, Math.min(Math.max(limit, 1), 100))
      for (const [i, item] of queue.entries()) {
        onProgress?.({
          current: i + 1,
          total: queue.length,
          account: item.title || '（无标题）',
          note: ''
        })
        const mark = await this.extractOne(
          item.id,
          { title: item.title, body: item.body, publishedAt: item.publishedAt },
          cfg
        )
        if (mark === 'activity') result.activities += 1
        else if (mark === 'skipped') result.skipped += 1
        else result.failed += 1
      }
      return result
    } finally {
      this.extracting = false
    }
  }

  /** 从设置里取模型配置；没配就直说缺什么，不要让用户对着一个泛泛的失败重试 */
  /** 抽出本校条件，随配置一起传下去 */
  private async aiConfig(): Promise<AiConfigInput & { ourContext: string }> {
    const s = await this.settings.get()
    if (!s.aiBaseURL || !s.aiModel) {
      throw new Error('还没有配置模型：请在「设置 → AI 服务」里填端点和模型，再回来抽取')
    }
    if (!s.aiApiKey && !s.aiIsLocal) {
      throw new Error('还没有配置模型密钥：请在「设置 → AI 服务」里填写')
    }
    return {
      provider: s.aiProvider,
      baseURL: s.aiBaseURL,
      model: s.aiModel,
      apiKey: s.aiApiKey,
      ourContext: s.benchOurContext
    }
  }
}
