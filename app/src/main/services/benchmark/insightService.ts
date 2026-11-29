/**
 * 灵感库：评分、排序、按「我想办什么」检索。
 *
 * 和 service.ts 分开的原因：那边是「把数据弄进来」，这边只管「已经进来的数据怎么看」。
 * 两者唯一的交集是都读 bench_article / bench_activity，但生命周期完全不同——
 * 采集要跑几分钟、要处理网络错误，而这里的每一步都是本地计算，几百毫秒内出结果。
 * 混在一起的话，看数据的人要读一大段抓取代码才能找到排序逻辑。
 */

import type { DatabaseSync } from 'node:sqlite'
import type {
  BenchIdeaInfo,
  BenchInsightFilter,
  BenchInsightItem,
  BenchInsightPage,
  BenchPeerRef,
  BenchRecalcResult,
  BenchScorePart
} from '../../../shared/benchmark'
import { clusterArticles, ideaMatch, scoreActivity } from './insight'
import { bucketKind } from './compare'

const MAX_LIMIT = 200
const DEFAULT_LIMIT = 40

function jsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []
  } catch {
    return []
  }
}

function jsonParts(raw: unknown): BenchScorePart[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const v = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    return v
      .map((x) => ({
        key: String(x?.key ?? '') as BenchScorePart['key'],
        label: String(x?.label ?? ''),
        score: Number(x?.score ?? 0),
        max: Number(x?.max ?? 100),
        why: String(x?.why ?? '')
      }))
      .filter((x) => x.label)
  } catch {
    return []
  }
}

/**
 * 全库重算。
 *
 * 纯本地：聚簇 → 逐篇评分 → 算百分位 → 落库。450 场活动大约一秒，
 * 所以可以放心在启动时跑一次、每轮抽取后再跑一次。
 *
 * 百分位必须在拿到全部分数之后才能算，所以是两遍：先算 raw，再排序定位，
 * 最后一次性写回——不要边算边写，那样每条 update 都是一次事务提交，
 * 450 条能把耗时从 0.2 秒拖到十几秒。
 */
export function recalcInsights(db: DatabaseSync): BenchRecalcResult {
  const started = Date.now()
  const rows = db
    .prepare(
      `select a.id, a.title, a.body, a.published_at,
              coalesce(s.school,'') school, coalesce(s.name,'') source_name,
              act.article_id is not null as has_act,
              act.kind, act.start_at, act.location, act.audience, act.org_form,
              act.join_method, act.co_organizer, act.duration, act.scale,
              act.promo_channels, act.agenda, act.highlights,
              act.migration_fit, act.migration_note, act.confidence
         from bench_article a
         left join bench_source s on s.id = a.source_id
         left join bench_activity act on act.article_id = a.id
        where a.body is not null and length(a.body) > 40`
    )
    .all() as Record<string, unknown>[]

  const clusters = clusterArticles(
    rows.map((r) => ({
      id: Number(r.id),
      school: String(r.school ?? ''),
      sourceName: String(r.source_name ?? ''),
      title: String(r.title ?? ''),
      publishedAt: (r.published_at as string | null) ?? null,
      startAt: (r.start_at as string | null) ?? null
    }))
  )

  type Pending = {
    articleId: number
    score: ReturnType<typeof scoreActivity>
    clusterId: string
    clusterSize: number
  }
  const pending: Pending[] = []

  for (const r of rows) {
    if (!r.has_act) continue
    const id = Number(r.id)
    const c = clusters.get(id) ?? { key: String(id), size: 1, publishers: 1, hasReview: false, siblings: [] }
    const score = scoreActivity({
      title: String(r.title ?? ''),
      body: String(r.body ?? ''),
      publishedAt: (r.published_at as string | null) ?? null,
      school: String(r.school ?? ''),
      cluster: { size: c.size, publishers: c.publishers, hasReview: c.hasReview },
      activity: {
        kind: String(r.kind ?? ''),
        startAt: (r.start_at as string | null) ?? null,
        location: String(r.location ?? ''),
        audience: String(r.audience ?? ''),
        orgForm: String(r.org_form ?? ''),
        joinMethod: String(r.join_method ?? ''),
        coOrganizer: String(r.co_organizer ?? ''),
        duration: String(r.duration ?? ''),
        scale: String(r.scale ?? ''),
        promoChannels: jsonArray(r.promo_channels),
        agenda: jsonArray(r.agenda),
        highlights: jsonArray(r.highlights),
        migrationFit: String(r.migration_fit ?? ''),
        migrationNote: String(r.migration_note ?? ''),
        confidence: Number(r.confidence ?? 0)
      }
    })
    pending.push({ articleId: id, score, clusterId: c.key, clusterSize: c.size })
  }

  // 百分位：最高的一条是 100，最低是 0。同分给同一个百分位，避免随机顺序影响名次
  const ordered = [...pending].sort((a, b) => b.score.total - a.score.total)
  const pctOf = new Map<number, number>()
  for (let i = 0; i < ordered.length; i += 1) {
    const t = ordered[i].score.total
    let j = i
    while (j + 1 < ordered.length && ordered[j + 1].score.total === t) j += 1
    const pct = ordered.length <= 1 ? 100 : Math.round((1 - i / (ordered.length - 1)) * 100)
    for (let k = i; k <= j; k += 1) pctOf.set(ordered[k].articleId, pct)
    i = j
  }

  const stmt = db.prepare(
    `update bench_activity
        set score_total = ?, score_buzz = ?, score_quality = ?, score_fit = ?,
            score_pct = ?, score_note = ?, score_detail = ?,
            cluster_id = ?, cluster_size = ?, clustered_at = datetime('now')
      where article_id = ?`
  )

  db.exec('BEGIN')
  try {
    for (const p of pending) {
      stmt.run(
        p.score.total,
        p.score.buzz,
        p.score.quality,
        p.score.fit,
        pctOf.get(p.articleId) ?? 0,
        p.score.note,
        JSON.stringify(p.score.parts),
        p.clusterId,
        p.clusterSize,
        p.articleId
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return {
    scored: pending.length,
    ms: Date.now() - started,
    message: pending.length
      ? `重算了 ${pending.length} 场活动，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒`
      : '库里还没有抽取过的活动'
  }
}

interface RawRow {
  article_id: number
  title: string
  url: string
  published_at: string | null
  school: string
  source_name: string
  kind: string
  start_at: string | null
  location: string
  scale: string
  highlights: string
  score_total: number
  score_buzz: number
  score_quality: number
  score_fit: number
  score_pct: number
  score_note: string
  score_detail: string
  cluster_id: string
  cluster_size: number
  body: string
}

/**
 * 一次查出来，检索与排序都在内存里做——450 条不需要分页查询，反而省事。
 *
 * includeArticles 打开时连「没抽成活动」的文章一起查。为什么检索要这样做：
 * 用户在「我想办辩论赛」里想看到的是**所有写过辩论赛的稿子**，
 * 而库里被判成活动的只有 454 篇，实测「新生辩论赛决赛」那三篇一篇都没进活动表——
 * 只查活动表的话，他搜「辩论赛」会得到「没有相关内容」的假结论。
 * 列表浏览仍然只看活动，不然一眼望去全是招生简章。
 */
function loadRows(db: DatabaseSync, includeArticles = false): RawRow[] {
  const sql = `select a.id as article_id, a.title, a.url, a.published_at,
              coalesce(s.school,'') school, coalesce(s.name,'') source_name,
              coalesce(act.kind,'') kind, act.start_at,
              coalesce(act.location,'') location, coalesce(act.scale,'') scale,
              coalesce(act.highlights,'[]') highlights,
              coalesce(act.score_total,-1) score_total,
              coalesce(act.score_buzz,0) score_buzz,
              coalesce(act.score_quality,0) score_quality,
              coalesce(act.score_fit,0) score_fit,
              coalesce(act.score_pct,0) score_pct,
              coalesce(act.score_note,'') score_note,
              coalesce(act.score_detail,'[]') score_detail,
              coalesce(act.cluster_id,'') cluster_id,
              coalesce(act.cluster_size,1) cluster_size,
              coalesce(a.body,'') body
         from bench_article a
         left join bench_activity act on act.article_id = a.id
         left join bench_source s on s.id = a.source_id
        where a.body is not null and length(a.body) > 40
          -- 停用的源不再进榜单。之前这里不看 enabled，用户把跑偏的号停用了，
          -- 它的稿子照样排在前排，停用按钮等于没用
          and (s.id is null or s.enabled <> 0)
          ${includeArticles ? '' : 'and act.article_id is not null'}`
  return db.prepare(sql).all() as unknown as RawRow[]
}

function homeSchool(db: DatabaseSync): string {
  const row = db.prepare('select name from bench_school where is_home = 1 limit 1').get() as
    | { name: string }
    | undefined
  return row?.name ?? ''
}

function daysAgoIso(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 一次列表请求里共用的东西，省得每个 toItem 都背五个参数 */
interface ListCtx {
  home: string
  rank: Map<number, number>
  rankTotal: number
  kindRank: Map<number, { rank: number; total: number }>
  buckets: Map<number, string>
  siblingsOf: (r: RawRow) => BenchInsightItem['siblings']
  peersOf: (r: RawRow) => BenchPeerRef[]
}

function toItem(r: RawRow, ctx: ListCtx): BenchInsightItem {
  const kr = ctx.kindRank.get(r.article_id)
  return {
    articleId: r.article_id,
    title: r.title,
    url: r.url,
    school: r.school,
    sourceName: r.source_name,
    publishedAt: r.published_at,
    isHome: !!ctx.home && r.school === ctx.home,
    kind: r.kind,
    startAt: r.start_at,
    location: r.location,
    scale: r.scale,
    highlights: jsonArray(r.highlights),
    total: r.score_total,
    buzz: r.score_buzz,
    quality: r.score_quality,
    fit: r.score_fit,
    pct: r.score_pct,
    rank: ctx.rank.get(r.article_id) ?? 0,
    rankTotal: ctx.rankTotal,
    bucket: ctx.buckets.get(r.article_id) ?? '其他',
    kindRank: kr?.rank ?? 0,
    kindTotal: kr?.total ?? 0,
    peers: ctx.peersOf(r),
    note: r.score_note || (r.score_total < 0 ? '这篇还没抽取活动字段，可以直接点开读原文' : ''),
    parts: jsonParts(r.score_detail),
    clusterId: r.cluster_id,
    clusterSize: r.cluster_size,
    siblings: ctx.siblingsOf(r)
  }
}

/**
 * 全库名次。
 *
 * 为什么不用百分位：454 场活动评分是整数，同分的一大片。
 * 百分位按「优于多少比例」算，前三条算下来都是 100，界面上就会并排写着
 * 三个「本批最优」——用户看不出谁更好，还以为是 bug。
 * 名次至少不会重复，而且「第 3 名」比「前 0.4%」好懂得多。
 *
 * 并列同分按反响分再排一次，再相同就按 id：排序必须是确定的，
 * 否则同一个活动刷新两次名次会变，看着像数据在跳。
 */
function buildRank(all: RawRow[]): { rank: Map<number, number>; total: number } {
  const scored = all.filter((r) => r.score_total >= 0)
  const ordered = [...scored].sort(
    (a, b) =>
      b.score_total - a.score_total || b.score_buzz - a.score_buzz || a.article_id - b.article_id
  )
  const map = new Map<number, number>()
  ordered.forEach((r, i) => map.set(r.article_id, i + 1))
  return { rank: map, total: ordered.length }
}

/**
 * 归一后的活动类型。
 *
 * kind 是模型抽出来的自由文本，常常为空或写成「校园文化活动」这种大帽子；
 * 标题里反而更常写着「辩论赛」「迎新晚会」。两边合起来认，命中率明显更高。
 *
 * 一次算全表、存成 map：一次请求里这几条路径（同类名次、同类更高分、逐条出卡片）
 * 都要用到同一个值，重复跑十几条正则是纯浪费——1700 篇会多出几十万次匹配。
 */
function computeBuckets(all: RawRow[]): Map<number, string> {
  const out = new Map<number, string>()
  for (const r of all) out.set(r.article_id, bucketKind(`${r.kind}${r.title}`))
  return out
}

/**
 * 「其他」「未标注类型」是杂物筐，里面从招聘启事到食堂菜单都有。
 * 拿这个筐做同类对比，等于把不相干的东西排成一列，出来的名次比没有还误导。
 */
function comparable(bucket: string): boolean {
  return bucket !== '其他' && bucket !== '未标注类型'
}

/**
 * 同类型名次。
 *
 * 为什么非要再加一个参照系：跨类型比分数不成立。一场 3000 人的迎新晚会
 * 天然比一场二十人的读书会「反响高」，但那不说明读书会办得差。
 * 用户看到「第 437 名」只会以为这个活动很差，而它在读书会里可能是第一。
 */
function buildKindRank(
  all: RawRow[],
  buckets: Map<number, string>
): Map<number, { rank: number; total: number }> {
  const groups = new Map<string, RawRow[]>()
  for (const r of all) {
    if (r.score_total < 0) continue
    const b = buckets.get(r.article_id) ?? '其他'
    if (!comparable(b)) continue
    const list = groups.get(b) ?? []
    list.push(r)
    groups.set(b, list)
  }
  const out = new Map<number, { rank: number; total: number }>()
  for (const [, list] of groups) {
    // 和全库名次用同一套并列规则，否则同一个活动在两个地方显示的名次会打架
    const ordered = [...list].sort(
      (a, b) =>
        b.score_total - a.score_total || b.score_buzz - a.score_buzz || a.article_id - b.article_id
    )
    ordered.forEach((r, i) => out.set(r.article_id, { rank: i + 1, total: ordered.length }))
  }
  return out
}

export function listInsights(db: DatabaseSync, filter: BenchInsightFilter): BenchInsightPage {
  const home = homeSchool(db)
  const hasQuery = !!(filter.query ?? '').trim()
  // 有检索词时连没抽成活动的文章一起查（见 loadRows 的注释）
  const all = loadRows(db, hasQuery)
  /*
   * 评分进度按「活动表」单独统计，不能用 all 的长度推算：
   * 检索时会连非活动文章一起查进来，那时 all 有一千多条，
   * 拿它当分母会显示「1244 场待评」，而实际待评是 0。
   */
  const stat = db
    .prepare(
      `select count(*) as total,
              sum(case when score_total < 0 then 1 else 0 end) as pending
         from bench_activity`
    )
    .get() as { total: number; pending: number } | undefined
  const pending = Number(stat?.pending ?? 0)
  const scored = Number(stat?.total ?? 0) - pending

  // 名次按全库算，不跟着筛选变：用户看「第 12 名」时，参照系应该是全部 454 场，
  // 而不是他刚点出来的那 30 条——后者会让人以为「筛一下名次就变了」。
  const { rank, total: rankTotal } = buildRank(all)

  // 类型归一一次算全表：下面同类名次、同类更高分、逐条出卡片都要用同一个值
  const buckets = computeBuckets(all)
  const kindRank = buildKindRank(all, buckets)

  /*
   * 类型清单给筛选下拉用，从全库算而不是从 pool 算——
   * 用户点了「只看外校」之后，下拉如果只剩三类，他会以为库里就这三类活动。
   */
  const bucketCount = new Map<string, number>()
  for (const r of all) {
    if (r.score_total < 0) continue
    const b = buckets.get(r.article_id) ?? '其他'
    bucketCount.set(b, (bucketCount.get(b) ?? 0) + 1)
  }
  const bucketList = [...bucketCount.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count)

  /*
   * 学校立不起来的源。实测这一类在真实库里是考研机构号（文都比邻考研心理、
   * 沪上学习），占掉全库三分之一、榜单前排全是「复试分数线解读」。
   * 这不是评分算错了，是数据来源跑偏了，得让人看见。
   */
  const unnamedSources = (
    db
      .prepare(
        `select coalesce(s.name,'') name, count(*) n
           from bench_activity act
           join bench_article a on a.id = act.article_id
           left join bench_source s on s.id = a.source_id
          where act.score_total >= 0 and coalesce(s.school,'') = ''
          group by s.id
          order by n desc
          limit 5`
      )
      .all() as { name: string; n: number }[]
  )
    .filter((x) => x.name)
    .map((x) => ({ name: x.name, count: Number(x.n) }))

  const days = Number(filter.days ?? 0)
  const since = days > 0 ? daysAgoIso(days) : ''

  // 一次遍历同时做三件事：时间/学校/类型的 SQL 级筛选、检索打分、排序
  let pool = all
  if (since) {
    pool = pool.filter((r) => {
      const when = (r.start_at || r.published_at || '').slice(0, 10)
      return when >= since
    })
  }
  if (filter.school) pool = pool.filter((r) => r.school === filter.school)
  if (filter.kind) pool = pool.filter((r) => r.kind.includes(filter.kind as string))
  if (filter.bucket) {
    pool = pool.filter((r) => (buckets.get(r.article_id) ?? '其他') === filter.bucket)
  }
  if (filter.scope === 'home') pool = pool.filter((r) => r.school === home)
  if (filter.scope === 'other') pool = pool.filter((r) => r.school !== home)

  const siblingsOf = (r: RawRow): BenchInsightItem['siblings'] => {
    if (!r.cluster_id || r.cluster_size <= 1) return []
    return all
      .filter((x) => x.cluster_id === r.cluster_id && x.article_id !== r.article_id)
      .sort((a, b) => (a.published_at ?? '').localeCompare(b.published_at ?? ''))
      .slice(0, 8)
      .map((x) => ({ id: x.article_id, title: x.title, publishedAt: x.published_at }))
  }

  /**
   * 同类里做得更好的几场。
   *
   * 这是「对标」唯一能落到具体动作上的地方：不告诉用户「人家 82 分你 61 分」，
   * 而是让他看见——同样是知识竞赛，人家发了四篇、三个号在推、写了规模。
   *
   * 每所学校只取一场：连着三条都来自同一个号，等于把同一个做法看了三遍。
   * 必须是他校——本校内部比出「人家更好」，对「借鉴」这件事没有用。
   */
  const peersOf = (r: RawRow): BenchPeerRef[] => {
    const b = buckets.get(r.article_id) ?? '其他'
    // 自己都没归属学校，就谈不上「别人」，也没法说清是跟谁对标
    if (!comparable(b) || r.score_total < 0 || !r.school) return []
    const ordered = all
      .filter(
        (x) =>
          x.article_id !== r.article_id &&
          x.score_total > r.score_total &&
          // 必须是别的学校。本校内部比出「人家更好」，对「借鉴」这件事没有用
          !!x.school &&
          x.school !== r.school &&
          // 同一场活动的其它推文不算「别人做得更好」，那是它自己的另一篇稿子
          x.cluster_id !== r.cluster_id &&
          (buckets.get(x.article_id) ?? '其他') === b
      )
      .sort((a, b2) => b2.score_total - a.score_total || b2.score_buzz - a.score_buzz)
    const out: BenchPeerRef[] = []
    const seen = new Set<string>()
    for (const x of ordered) {
      const key = x.school || x.source_name || String(x.article_id)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        articleId: x.article_id,
        title: x.title,
        url: x.url,
        school: x.school,
        total: x.score_total,
        buzz: x.score_buzz,
        quality: x.score_quality,
        note: x.score_note
      })
      if (out.length >= 3) break
    }
    return out
  }

  const ctx: ListCtx = { home, rank, rankTotal, kindRank, buckets, siblingsOf, peersOf }

  const query = (filter.query ?? '').trim()
  let fallbackNote = ''

  if (query) {
    const matched = pool
      .map((r) => ({
        r,
        m: ideaMatch(query, {
          title: r.title,
          kind: r.kind,
          highlights: jsonArray(r.highlights),
          body: r.body.slice(0, 3000)
        })
      }))
      .filter((x) => x.m.score >= 25)
      .sort((a, b) => b.m.score - a.m.score || b.r.score_total - a.r.score_total)

    if (matched.length) {
      const limited = matched.slice(0, Math.min(MAX_LIMIT, filter.limit ?? DEFAULT_LIMIT))
      return {
        items: limited.map((x) => ({ ...toItem(x.r, ctx), match: x.m })),
        total: matched.length,
        scored,
        pending,
        buckets: bucketList,
        unnamedSources
      }
    }

    /*
     * 一条都没命中时，别直接给空列表。
     *
     * 用户写下「我想办知识竞赛」，得到的如果是「没有结果」，他会以为软件没数据；
     * 而他真正需要的是「那我该看什么」。所以退一步：把这句话归到某个活动类目
     * （竞赛、晚会、志愿…），给这个类目里反响最好的几场，并说明为什么给的是它们。
     */
    const fallbackBucket = bucketKind(query)
    const sameKind = pool
      .filter((r) => (buckets.get(r.article_id) ?? '其他') === fallbackBucket)
      .sort((a, b) => b.score_total - a.score_total || b.score_buzz - a.score_buzz)
      .slice(0, Math.min(MAX_LIMIT, filter.limit ?? DEFAULT_LIMIT))
    if (comparable(fallbackBucket) && sameKind.length) {
      fallbackNote = `没找到和「${query}」直接对应的活动，下面是库里${fallbackBucket}类里反响最好的 ${sameKind.length} 场——同类活动的办法和宣传节奏仍然可以参考。`
      return {
        items: sameKind.map((r) => toItem(r, ctx)),
        total: sameKind.length,
        scored,
        pending,
        buckets: bucketList,
        unnamedSources,
        fallbackNote
      }
    }

    const top = pool.sort((a, b) => b.score_total - a.score_total).slice(0, 8)
    fallbackNote = top.length
      ? `库里暂时没有和「${query}」相近的活动。下面是整体反响最好的 ${top.length} 场，可以先看看别人怎么把一个活动做出声量。`
      : ''
    return {
      items: top.map((r) => toItem(r, ctx)),
      total: top.length,
      scored,
      pending,
      buckets: bucketList,
      unnamedSources,
      fallbackNote
    }
  }

  // 排序前先复制：pool 可能还是 all 的引用，原地 sort 会打乱后来 siblingsOf 的取数
  pool = [...pool]
  const sort = filter.sort ?? 'score'
  if (sort === 'time') {
    pool.sort((a, b) =>
      (b.start_at || b.published_at || '').localeCompare(a.start_at || a.published_at || '')
    )
  } else if (sort === 'buzz') {
    pool.sort((a, b) => b.score_buzz - a.score_buzz || b.score_total - a.score_total)
  } else {
    /*
     * 直接按名次表排，不再自己写一遍比较逻辑。
     * 之前这里是 `total desc, pct desc`，而名次表是 `total desc, buzz desc, id asc`——
     * 两套规则在同分时给出不同顺序，界面上就出现「第 1 名、第 3 名、第 2 名」。
     * 名次已经算好了，照着排就不会错。
     */
    const far = Number.MAX_SAFE_INTEGER
    pool.sort(
      (a, b) => (rank.get(a.article_id) ?? far) - (rank.get(b.article_id) ?? far)
    )
  }

  const offset = Math.max(0, Number(filter.offset ?? 0))
  const limit = Math.min(MAX_LIMIT, Number(filter.limit ?? DEFAULT_LIMIT))
  const slice = pool.slice(offset, offset + limit)
  return {
    items: slice.map((r) => toItem(r, ctx)),
    total: pool.length,
    scored,
    pending,
    buckets: bucketList,
    unnamedSources
  }
}

export function saveIdea(db: DatabaseSync, text: string): number {
  const clean = (text || '').trim().slice(0, 200)
  if (!clean) return 0
  const exists = db.prepare('select id from bench_idea where text = ? limit 1').get(clean) as
    | { id: number }
    | undefined
  if (exists) return exists.id
  const info = db.prepare('insert into bench_idea (text) values (?)').run(clean)
  return Number(info.lastInsertRowid ?? 0)
}

export function listIdeas(db: DatabaseSync): BenchIdeaInfo[] {
  const rows = db
    .prepare('select id, text, created_at from bench_idea order by id desc limit 50')
    .all() as { id: number; text: string; created_at: string }[]
  return rows.map((r) => ({ id: r.id, text: r.text, createdAt: r.created_at }))
}

export function removeIdea(db: DatabaseSync, id: number): boolean {
  const info = db.prepare('delete from bench_idea where id = ?').run(id)
  return Number(info.changes ?? 0) > 0
}
