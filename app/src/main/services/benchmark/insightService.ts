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

function toItem(
  r: RawRow,
  home: string,
  siblingsOf: (r: RawRow) => BenchInsightItem['siblings'],
  rank: Map<number, number>,
  rankTotal: number
): BenchInsightItem {
  return {
    articleId: r.article_id,
    title: r.title,
    url: r.url,
    school: r.school,
    sourceName: r.source_name,
    publishedAt: r.published_at,
    isHome: !!home && r.school === home,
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
    rank: rank.get(r.article_id) ?? 0,
    rankTotal,
    note: r.score_note || (r.score_total < 0 ? '这篇还没抽取活动字段，可以直接点开读原文' : ''),
    parts: jsonParts(r.score_detail),
    clusterId: r.cluster_id,
    clusterSize: r.cluster_size,
    siblings: siblingsOf(r)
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
        items: limited.map((x) => ({ ...toItem(x.r, home, siblingsOf, rank, rankTotal), match: x.m })),
        total: matched.length,
        scored,
        pending
      }
    }

    /*
     * 一条都没命中时，别直接给空列表。
     *
     * 用户写下「我想办知识竞赛」，得到的如果是「没有结果」，他会以为软件没数据；
     * 而他真正需要的是「那我该看什么」。所以退一步：把这句话归到某个活动类目
     * （竞赛、晚会、志愿…），给这个类目里反响最好的几场，并说明为什么给的是它们。
     */
    const bucket = bucketKind(query)
    const sameKind = pool
      .filter((r) => bucketKind(`${r.kind}${r.title}`) === bucket)
      .sort((a, b) => b.score_total - a.score_total || b.score_buzz - a.score_buzz)
      .slice(0, Math.min(MAX_LIMIT, filter.limit ?? DEFAULT_LIMIT))
    if (bucket !== '未标注类型' && bucket !== '其他' && sameKind.length) {
      fallbackNote = `没找到和「${query}」直接对应的活动，下面是库里${bucket}类里反响最好的 ${sameKind.length} 场——同类活动的办法和宣传节奏仍然可以参考。`
      return { items: sameKind.map((r) => toItem(r, home, siblingsOf, rank, rankTotal)), total: sameKind.length, scored, pending, fallbackNote }
    }

    const top = pool.sort((a, b) => b.score_total - a.score_total).slice(0, 8)
    fallbackNote = top.length
      ? `库里暂时没有和「${query}」相近的活动。下面是整体反响最好的 ${top.length} 场，可以先看看别人怎么把一个活动做出声量。`
      : ''
    return { items: top.map((r) => toItem(r, home, siblingsOf, rank, rankTotal)), total: top.length, scored, pending, fallbackNote }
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
    items: slice.map((r) => toItem(r, home, siblingsOf, rank, rankTotal)),
    total: pool.length,
    scored,
    pending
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
