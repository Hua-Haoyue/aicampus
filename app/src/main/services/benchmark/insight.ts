/**
 * 活动评分：把「一篇推文」读成「一场活动值不值得学」。
 *
 * 为什么不用阅读量、在看数：
 * 微信网页端从 2023 年起就不再给未登录访问者返回这些数了。实测两件事——
 * 文章页里的 `window.read_num` 恒为 0、`__QMTPL_SSR_DATA__.appmsg_bar_data` 是空对象；
 * 官方接口 `mp/getappmsgext` 返回 ret=0，但 read_num / like_num / comment_count
 * 一个字段都没有，要拿到得带登录态 cookie。而客户装这个软件不该需要登录任何号。
 *
 * 所以衡量「反响」只用**能看见、能核对**的东西：
 * - 这场活动前后发了几篇推文（预告、招募、倒计时、回顾、获奖名单）
 * - 有几个号在推（校级号 + 学院号同时发，说明是全校层面的事）
 * - 有没有收尾稿（有「圆满落幕」「获奖名单」才算真的办成了，不是只发了张海报）
 * - 有没有写出规模（人数是原文自己写的，不是我们估的）
 * - 是不是系列/届次活动（「第三届」说明前两届活下来了）
 *
 * 这些证据都不如阅读数直观，但它们**可核对**：界面上每一项都能点开看到具体是哪几篇。
 * 编一个「阅读 1.2 万」出来，客户一问就穿帮，而且会让他按错误的判断去学。
 *
 * 这个文件不 import electron，也不碰数据库，可以单独跑、单独测。
 */

import { parseScale } from './compare'

// ---------- 标题归一 ----------

/** 这些词只说明「这是第几次通知」，不说明「这是什么活动」，比对前先摘掉 */
const NOISE_WORDS = [
  '来啦',
  '来袭',
  '重磅',
  '预告',
  '通知',
  '公告',
  '公示',
  '报名',
  '招募',
  '纳新',
  '招新',
  '招干',
  '倒计时',
  '即将',
  '即将开启',
  '开启',
  '启动',
  '等你',
  '请查收',
  '速递',
  '速看',
  '围观',
  '剧透',
  '回顾',
  '总结',
  '圆满',
  '落幕',
  '收官',
  '顺利',
  '举行',
  '举办',
  '成功',
  '精彩',
  '第一弹',
  '第二弹',
  '第三弹',
  '收藏',
  '转发',
  '扩散',
  '提醒',
  '指南',
  '攻略',
  '安排',
  '抢先看',
  '新鲜出炉',
  '看过来',
  '了解一下',
  // 栏目名：公众号爱把体裁写进标题的方括号里，「【现场】」不属于活动名。
  // 不摘掉它，同一个号所有【现场】稿都会因为共享这两个字而被判成同一场活动——
  // 实测就是这样把 38 篇不同活动并成了一场。
  '现场',
  '直击',
  '花絮',
  '图集',
  '视频',
  '直播',
  '推送',
  '特辑',
  '专题',
  '系列报道',
  '记者团',
  '新媒体'
]

/** 「圆满落幕」「顺利举行」这类收尾信号：有它说明活动真的办完了，不是只发了张海报 */
const REVIEW_WORDS =
  /回顾|总结|圆满|落幕|收官|顺利|成功举办|成功举行|获奖|名单|颁奖|花絮|现场直击|精彩瞬间|赛后|收官/

/** 「第三届」「第 12 期」这类届次：说明这个活动活过了前几届 */
const EDITION_RE = /第\s*([一二三四五六七八九十百\d]{1,4})\s*[届期季]/

/** 年份：跨年不能并成同一场 */
const YEAR_RE = /(20\d{2})/

const CN_NUM: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十一: 11,
  十二: 12
}

function normalizeTitle(raw: string): string {
  let s = (raw || '').normalize('NFKC')
  s = s.replace(/[\s\u00a0]+/g, '')
  /*
   * 竖线两边通常是「栏目 | 标题」，但也可能是「标题 | 栏目」。
   * 不能像早先那样一律砍掉后半：`学在复旦 | 外国语言文学系` 砍完只剩「学在复旦」，
   * 于是这个号所有的院系介绍稿都成了同一句话，整批被并成一场活动。
   * 按长度判断——短的那边是栏目，留下长的那边。
   */
  const parts = s.split(/[|｜丨]/).filter(Boolean)
  if (parts.length >= 2) {
    const head = parts[0]
    const tail = parts.slice(1).join('')
    s = head.length <= 8 ? tail : head
  }
  // 方括号里基本都是栏目（【现场】【预告】），整块丢掉；内容留在标题里会污染相似度
  s = s.replace(/【[^】]{0,10}】/g, '')
  s = s.replace(/\[[^\]]{0,10}\]/g, '')
  s = s.replace(/[「」“”"'‘’《》〈〉【】\[\]（）()]/g, '')
  s = s.replace(/[!！?？。，、,.;:~～—-]+/g, '')
  return s
}

/** 摘掉噪声词、年份之后剩下的「事情本身」 */
export function coreTitle(raw: string): string {
  let s = normalizeTitle(raw)
  for (const w of NOISE_WORDS) s = s.split(w).join('')
  s = s.replace(new RegExp(YEAR_RE.source, 'g'), '')
  s = s.replace(/级/g, '')
  return s.trim()
}

function editionOf(raw: string): number | null {
  const m = EDITION_RE.exec(normalizeTitle(raw))
  if (!m) return null
  const token = m[1]
  if (/^\d+$/.test(token)) return Number(token)
  return CN_NUM[token] ?? null
}

function yearOf(raw: string): number | null {
  const m = YEAR_RE.exec(normalizeTitle(raw))
  return m ? Number(m[1]) : null
}

/**
 * 「一周活动预告」这类汇总稿。
 *
 * 它们一期一篇、标题几乎一样（只差日期），时间上又挨着，放进聚簇就会把
 * 整学期的周报并成一场「活动」，顺手给这场不存在的活动加上十几篇的分。
 * 这类稿子本身也不是活动，单独成簇即可。
 */
const DIGEST_RE =
  /一周(活动|预览|预告|资讯)|本周(活动|预览|预告)|下周(活动|预览|预告)|活动日历|活动汇总|活动一览|活动清单|周末去哪儿|活动速览/

export function isDigest(title: string): boolean {
  return DIGEST_RE.test(title || '')
}

/** 字符二元组。中文标题没有空格分词可用，二元组是最省事又不依赖词典的办法 */function bigrams(s: string): Set<string> {
  const t = s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
  const out = new Set<string>()
  for (let i = 0; i < t.length - 1; i += 1) out.add(t.slice(i, i + 2))
  if (t.length === 1) out.add(t)
  return out
}

/**
 * 标题相似度，用「交集占较短一方的比例」而不是 Jaccard。
 *
 * 因为同一场活动的两篇稿子长度差很多：「迎新晚会」四个字 vs
 * 「2025 级复旦大学迎新晚会新生节目招募来啦」。Jaccard 会被长标题稀释到 0.2 以下，
 * 明明是一件事却并不到一起。除以较短一方，短标题只要被长标题完整覆盖就能得高分。
 */
export function titleSimilarity(a: string, b: string): number {
  const A = bigrams(coreTitle(a))
  const B = bigrams(coreTitle(b))
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const g of A) if (B.has(g)) hit += 1
  if (hit < 3) return 0
  return hit / Math.min(A.size, B.size)
}

// ---------- 聚簇 ----------

/**
 * 最长公共子串长度。
 *
 * 只看 bigram 比例会出事：「化工学院…社会实践宣讲会」和「化工学院…社会实践立项答辩」
 * 共享十几个字，比例过线，但这是两场不同的活动。真正能区分的是**差异在哪**：
 * 共享的是「学院 + 社会实践」这种大帽子，剩下的「宣讲会 / 答辩」才是活动本身。
 * 所以额外要求共享片段足够长、且差异部分不能只是换了个体裁词。
 */
export function longestCommonRun(a: string, b: string): number {
  const A = coreTitle(a)
  const B = coreTitle(b)
  if (!A || !B) return 0
  let best = 0
  const prev = new Array<number>(B.length + 1).fill(0)
  for (let i = 1; i <= A.length; i += 1) {
    for (let j = B.length; j >= 1; j -= 1) {
      if (A[i - 1] === B[j - 1]) {
        prev[j] = prev[j - 1] + 1
        if (prev[j] > best) best = prev[j]
      } else {
        prev[j] = 0
      }
    }
  }
  return best
}

export interface ClusterInput {
  id: number
  school: string
  sourceName: string
  title: string
  publishedAt: string | null
  /** 活动举办时间。有它才能判断「这两篇说的是不是同一天的事」 */
  startAt?: string | null
}

export interface ClusterInfo {
  /** 簇标识，同一场活动共用一个。取最早那篇的 id，稳定且不需要额外哈希 */
  key: string
  /** 这一簇里有几篇推文 */
  size: number
  /** 涉及几个号 */
  publishers: number
  /** 有没有收尾稿 */
  hasReview: boolean
  /** 关联的其它篇目（给界面做「这场活动发过哪几篇」用） */
  siblings: { id: number; title: string; publishedAt: string | null }[]
}

/**
 * 把文章按「同一场活动」聚起来。
 *
 * 三条同时成立才并：
 * 1. 同一所学校——跨校的「迎新晚会」是两件事；
 * 2. 举办时间相近（有 start_at 就用它，没有就用发布时间，前后 21 天）——
 *    同一场活动的前后几篇稿子通常在一两周内发完，而「三月宣讲会」和「五月答辩」
 *    光看标题几乎是同一句话，只有时间能拆开；
 * 3. 标题既要有足够长的共享片段，整体又要够像。
 *
 * 加时间窗之前，上海应用技术大学「化工学院」的号有 38 篇不同活动被并成了一场，
 * 榜单一拉开前八名全是它——这不是标题算法不够聪明，是缺了「同一天」这个硬约束。
 */
export function clusterArticles(items: ClusterInput[]): Map<number, ClusterInfo> {
  const bySchool = new Map<string, ClusterInput[]>()
  const digests: ClusterInput[] = []
  for (const it of items) {
    if (isDigest(it.title)) {
      digests.push(it)
      continue
    }
    const list = bySchool.get(it.school) ?? []
    list.push(it)
    bySchool.set(it.school, list)
  }

  const parent = new Map<number, number>()
  const find = (x: number): number => {
    let r = x
    while (parent.get(r) !== r) r = parent.get(r) as number
    while (parent.get(x) !== r) {
      const next = parent.get(x) as number
      parent.set(x, r)
      x = next
    }
    return r
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb))
  }

  const anchor = (it: ClusterInput): number => {
    const when = it.startAt || it.publishedAt
    return when ? Date.parse(when.replace(' ', 'T')) : NaN
  }

  for (const it of items) parent.set(it.id, it.id)

  for (const list of bySchool.values()) {
    if (list.length < 2) continue
    // 按时间排序后只需要比「附近的」，避免一千篇的学校做五十万次比较
    const sorted = [...list]
      .map((it) => ({ it, t: anchor(it) }))
      .sort((a, b) => (Number.isFinite(a.t) ? a.t : 0) - (Number.isFinite(b.t) ? b.t : 0))

    for (let i = 0; i < sorted.length; i += 1) {
      const a = sorted[i]
      const ya = yearOf(a.it.title) ?? (Number((a.it.publishedAt ?? '').slice(0, 4)) || null)
      const ea = editionOf(a.it.title)
      for (let j = i + 1; j < sorted.length; j += 1) {
        const b = sorted[j]
        // 时间锚点相差超过 21 天，后面只会更远，直接断
        if (Number.isFinite(a.t) && Number.isFinite(b.t) && b.t - a.t > 21 * 86_400_000) break
        const yb = yearOf(b.it.title) ?? (Number((b.it.publishedAt ?? '').slice(0, 4)) || null)
        if (ya && yb && ya !== yb) continue
        const eb = editionOf(b.it.title)
        if (ea && eb && ea !== eb) continue
        const sim = titleSimilarity(a.it.title, b.it.title)
        if (sim < 0.62) continue
        const run = longestCommonRun(a.it.title, b.it.title)
        // 几乎同题的照收；只是「同一个大帽子」的不收
        if (run < 5 && sim < 0.85) continue
        union(a.it.id, b.it.id)
      }
    }
  }

  const groups = new Map<number, ClusterInput[]>()
  for (const it of items) {
    const root = find(it.id)
    const list = groups.get(root) ?? []
    list.push(it)
    groups.set(root, list)
  }

  const out = new Map<number, ClusterInfo>()
  for (const [, list] of groups) {
    const sorted = [...list].sort((a, b) => (a.publishedAt ?? '').localeCompare(b.publishedAt ?? ''))
    const publishers = new Set(list.map((x) => x.sourceName).filter(Boolean)).size
    const hasReview = list.some((x) => REVIEW_WORDS.test(x.title))
    const info: ClusterInfo = {
      key: String(sorted[0].id),
      size: list.length,
      publishers: Math.max(1, publishers),
      hasReview,
      siblings: sorted.map((x) => ({ id: x.id, title: x.title, publishedAt: x.publishedAt }))
    }
    for (const x of list) out.set(x.id, info)
  }
  return out
}

// ---------- 评分 ----------

/** 评分只需要这些字段，方便单测直接构造，不用建库 */
export interface ScoreInput {
  title: string
  body: string
  publishedAt: string | null
  school: string
  cluster: { size: number; publishers: number; hasReview: boolean }
  activity: {
    kind: string
    startAt: string | null
    location: string
    audience: string
    orgForm: string
    joinMethod: string
    coOrganizer: string
    duration: string
    scale: string
    promoChannels: string[]
    agenda: string[]
    highlights: string[]
    migrationFit: string
    migrationNote: string
    confidence: number
  } | null
}

/** 一项分数背后的依据。界面上要能逐条展开，所以必须写人话 */
export interface ScorePart {
  key: 'buzz' | 'quality' | 'fit'
  label: string
  score: number
  max: number
  /** 这一项为什么得这么多分，一句人话 */
  why: string
}

export interface InsightScore {
  /** 综合分 0-100，界面主排序用 */
  total: number
  buzz: number
  quality: number
  fit: number
  /** 一句话结论，卡片上直接显示 */
  note: string
  parts: ScorePart[]
  /** 是否足够可信，供界面标「样本单薄」 */
  thin: boolean
}

const clamp = (n: number, lo = 0, hi = 100): number => Math.max(lo, Math.min(hi, n))

/**
 * 反响分。
 *
 * 每一项都对应一个能查证的事实，没有一项是「感觉」。权重为什么这么排：
 * 篇数最重——一个活动值不值得发四篇稿子，是办活动的人自己的判断，比事后
 * 任何评分都准；收尾稿次之，它区分「办成了」和「只喊了一嗓子」。
 */
function buzzOf(input: ScoreInput): { score: number; why: string } {
  const c = input.cluster
  const facts: string[] = []
  /*
   * 起分 22 + 单篇 8 = 30。
   *
   * 起分的意思不是「及格」，是「这件事发生过」——一篇推文至少证明有人张罗过。
   * 但只有一篇时它和「招生简章」没有区别，所以单篇只能拿到 8 分：
   * 一场值得学的活动，通常不会只有一张海报。
   */
  let score = 22 + 8

  // 连续推送：预告、招募、倒计时、现场、回顾。多一篇多一次触达，也多重一层组织投入
  const extra = Math.max(0, c.size - 1)
  if (extra > 0) {
    score += Math.min(26, extra * 9 + (extra >= 3 ? 4 : 0))
    facts.push(`连续 ${c.size} 篇`)
  }

  // 跨号：校级号和学院号同时推，是「全校层面的事」的信号
  if (c.publishers >= 2) {
    score += c.publishers >= 3 ? 14 : 10
    facts.push(`${c.publishers} 个号在推`)
  }

  // 收尾稿：区分「办成了」和「只发了张海报」
  if (c.hasReview) {
    score += 12
    facts.push('有收尾稿')
  }

  // 规模：原文自己写的数，不是估的
  const scale = parseScale(input.activity?.scale ?? '') ?? parseScale(input.body.slice(0, 4000))
  if (scale !== null) {
    score += scale >= 1000 ? 18 : scale >= 300 ? 14 : scale >= 100 ? 10 : 6
    facts.push(`规模约 ${scale} 人`)
  }

  // 系列/届次：办到第三届，说明前两届没砸
  if (editionOf(input.title)) {
    score += 8
    facts.push('届次活动')
  }

  const final = clamp(score)
  const why = facts.length ? facts.join('、') : '只有一篇，没写规模和联动'
  return { score: final, why }
}

/** 内容质量：信息写全没有。这不是文笔，是「照着做能不能落地」 */
function qualityOf(input: ScoreInput): { score: number; why: string } {
  const a = input.activity
  if (!a) return { score: 0, why: '还没抽取出活动字段' }
  let score = 0
  const missing: string[] = []

  if (a.startAt) score += 14
  else missing.push('时间')
  if (a.location) score += 10
  else missing.push('地点')
  if (a.joinMethod) score += 12
  else missing.push('参与方式')
  if (a.agenda.length) score += 12
  if (a.highlights.length) score += 14
  if (a.coOrganizer) score += 6
  if (a.scale) score += 8
  if (a.promoChannels.length) score += 6

  const len = input.body.replace(/\s/g, '').length
  if (len >= 1200) score += 14
  else if (len >= 600) score += 10
  else if (len >= 200) score += 4

  // 置信度低的内容，宁可往下压，也不要让「没抽准」的稿子排到前面
  score *= 0.7 + 0.3 * clamp(a.confidence, 0, 1)

  const final = clamp(Math.round(score))
  const why = missing.length
    ? `缺 ${missing.join('、')}`
    : a.highlights.length
      ? `要素齐全，写了 ${a.highlights.length} 个特色环节`
      : '要素齐全'
  return { score: final, why }
}

/** 可迁移性：搬得动吗。模型评过就用模型的，没评过用可观测的线索兜底 */
function fitOf(input: ScoreInput): { score: number; why: string } {
  const a = input.activity
  const base: Record<string, number> = { easy: 82, possible: 68, hard: 46, unsuitable: 20 }
  let score = a && base[a.migrationFit] ? base[a.migrationFit] : 55
  const notes: string[] = []

  const text = `${input.title}${a?.kind ?? ''}${a?.audience ?? ''}`
  // 只对本院、本专业开放的活动，别的学校照搬意义有限
  if (/本院|本系|本专业|专业内|课题组|实验室/.test(text)) {
    score -= 8
    notes.push('限本专业')
  }
  if (/全校|全校师生|全体学生|不限/.test(text)) {
    score += 6
    notes.push('面向全校')
  }
  // 千人以上的活动对场地和预算要求高，不是每个学校都搬得动
  const scale = parseScale(a?.scale ?? '')
  if (scale !== null && scale >= 1000) {
    score -= 6
    notes.push('规模大')
  }
  if (a?.coOrganizer) {
    score += 4
    notes.push('有协办可借力')
  }

  const final = clamp(Math.round(score))
  const fitText =
    a?.migrationNote ||
    (notes.length ? notes.join('、') : '没有明显门槛')
  return { score: final, why: fitText }
}

/** 把三项拼成一句人话。这句会直接印在卡片上，所以要具体，不能是套话 */
function noteOf(buzz: ScorePart, quality: ScorePart, fit: ScorePart): string {
  const head = buzz.why
  const tail =
    fit.score >= 80
      ? '照搬门槛低'
      : fit.score >= 60
        ? '改一改能用'
        : fit.score >= 40
          ? '要动不少资源'
          : '大概率搬不动'
  const gap = quality.score < 45 ? '，但稿子写得很简，细节得去问人' : ''
  return `${head}；${tail}${gap}`
}

export function scoreActivity(input: ScoreInput): InsightScore {
  const b = buzzOf(input)
  const q = qualityOf(input)
  const f = fitOf(input)
  const parts: ScorePart[] = [
    { key: 'buzz', label: '反响', score: b.score, max: 100, why: b.why },
    { key: 'quality', label: '信息完整', score: q.score, max: 100, why: q.why },
    { key: 'fit', label: '可借鉴', score: f.score, max: 100, why: f.why }
  ]
  /*
   * 权重：反响 45%、信息完整 35%、可借鉴 20%。
   *
   * 「可借鉴」权重最低不是因为它不重要，而是因为它**几乎没有区分度**——
   * 库里 454 场活动全是校园活动，模型给的可迁移性八成是 easy/possible，
   * 给它三成权重等于白送二十几分，排序就被抹平了。真正能拉开差距的是
   * 办得怎么样（反响）和写没写清楚（能不能照着做）。
   */
  const total = Math.round(b.score * 0.45 + q.score * 0.35 + f.score * 0.2)
  return {
    total: clamp(total),
    buzz: b.score,
    quality: q.score,
    fit: f.score,
    note: noteOf(parts[0], parts[1], parts[2]),
    parts,
    thin: input.cluster.size <= 1 && !input.cluster.hasReview
  }
}

// ---------- 「我想办什么」检索 ----------

/**
 * 活动类型词表。
 *
 * 用户输入的是「想办什么」，不是关键词。他会写「我想办一个知识竞赛」
 * 「搞个能吸引新生的活动」——里面一半是口语。所以先在句子里认出**活动类型**，
 * 用它去检索；认不出来时再退回整句匹配。
 *
 * 词表只收「能对应到一类活动」的词，不收「活动」「项目」这种什么都能套的。
 */
const ACTIVITY_LEXICON = [
  '知识竞赛',
  '竞赛',
  '比赛',
  '辩论',
  '演讲',
  '征文',
  '摄影',
  '短视频',
  '晚会',
  '音乐会',
  '音乐节',
  '演出',
  '话剧',
  '戏剧',
  '歌手',
  '讲座',
  '沙龙',
  '论坛',
  '读书会',
  '分享会',
  '市集',
  '集市',
  '夜市',
  '义卖',
  '志愿',
  '公益',
  '支教',
  '献血',
  '运动会',
  '篮球',
  '足球',
  '羽毛球',
  '乒乓',
  '跑步',
  '马拉松',
  '招新',
  '纳新',
  '培训',
  '训练营',
  '工作坊',
  '素拓',
  '夏令营',
  '联谊',
  '交友',
  '舞会',
  '展览',
  '画展',
  '嘉年华',
  '研学',
  '参观',
  '社会实践',
  '创新创业',
  '路演',
  '答辩',
  '宿舍',
  '寝室',
  '班级',
  '社团',
  '文化节',
  '艺术节',
  '科技节',
  '迎新',
  '毕业',
  '心理健康',
  '职业规划',
  '就业'
]

/**
 * 同义词。用户说「竞赛」，库里可能写成「大赛」「挑战赛」；
 * 说「讲座」，库里可能是「分享会」「报告会」。不扩展就等于搜不到。
 */
const SYNONYMS: Record<string, string[]> = {
  竞赛: ['比赛', '大赛', '挑战赛', '赛事', '擂台', '答题', '知识竞赛'],
  比赛: ['竞赛', '大赛', '挑战赛', '赛事'],
  讲座: ['分享会', '报告会', '论坛', '沙龙', '宣讲'],
  分享会: ['讲座', '沙龙', '交流会'],
  晚会: ['演出', '歌会', '文艺汇演', '联欢'],
  演出: ['晚会', '音乐会', '话剧', '表演'],
  市集: ['集市', '摆摊', '嘉年华', '夜市', '摊位'],
  志愿: ['公益', '义工', '支教', '志愿服务'],
  招新: ['纳新', '招募', '招干'],
  培训: ['工作坊', '训练营', '素拓', '讲座'],
  运动: ['运动会', '体育', '球赛', '跑步'],
  展览: ['展出', '作品展', '画展'],
  联谊: ['交友', '舞会', '联欢'],
  心理健康: ['心理', '减压', '情绪'],
  就业: ['职业规划', '求职', '招聘', '实习']
}

/**
 * 主题词。
 *
 * 用户常常不写「活动类型」，而写「面向谁 / 什么主题」：
 * 「能吸引新生的活动」「想搞个跟心理有关的」。这类句子里根本没有活动名，
 * 只靠类型词表会一条都搜不到。主题词单独成表，检索时给较低权重——
 * 它决定「哪一类内容」，不决定「办的是什么形式」。
 */
const THEME_LEXICON = [
  '新生',
  '毕业',
  '心理',
  '减压',
  '就业',
  '求职',
  '考研',
  '保研',
  '留学',
  '国际',
  '留学生',
  '传统',
  '国风',
  '汉服',
  '非遗',
  '科技',
  '创新',
  '创业',
  '艺术',
  '音乐',
  '舞蹈',
  '戏剧',
  '体育',
  '健身',
  '环保',
  '绿色',
  '乡村',
  '支教',
  '女性',
  '亲子',
  '校友',
  '军训',
  '宿舍',
  '食堂',
  '班级',
  '社团',
  '志愿',
  '公益',
  '红色',
  '党史',
  '安全',
  '反诈',
  '消防',
  '健康',
  '睡眠',
  '摄影',
  '书法',
  '读书',
  '朗诵',
  '美食',
  '电竞',
  '动漫',
  '人工智能',
  '编程'
]

/** 口语前缀，去掉之后剩下的才是「想办的东西」 */
const SPEECH_PREFIX =
  /^(我|我们)?(想|要|准备|打算|计划|希望)?(办|搞|做|组织|策划|弄|举办|搞个|办个|做个|来)(一?个|一场|一次|一期|下)?/

function grams(s: string): Set<string> {
  return bigrams(s)
}

function coverage(query: Set<string>, doc: Set<string>): number {
  if (!query.size) return 0
  let hit = 0
  for (const g of query) if (doc.has(g)) hit += 1
  return hit / query.size
}

export interface IdeaDoc {
  title: string
  kind: string
  highlights: string[]
  body: string
}

export interface IdeaMatch {
  /** 0-100，越大越相关 */
  score: number
  /** 命中了哪些词，界面上直接显示「因为提到了 XX」 */
  hits: string[]
}

/**
 * 把「我想办…… 」打成一个相关度。
 *
 * 权重排序的道理：标题是作者对这场活动最凝练的概括，命中标题基本就是同类活动；
 * 类型字段（kind）是抽取出来的规整标签，比标题更准但有时为空；正文命中只能说明
 * 「提到过」，一篇讲晚会的稿子里提一句「知识竞赛」不该排到前面。
 */
export function ideaMatch(query: string, doc: IdeaDoc): IdeaMatch {
  const raw = (query || '').normalize('NFKC').trim()
  if (!raw) return { score: 0, hits: [] }

  const stripped = raw.replace(SPEECH_PREFIX, '').replace(/[的了吧呀啊嘛呢]+$/g, '').trim()
  const base = stripped || raw

  // 句子里认出的活动类型词，长的优先（「知识竞赛」不能退化成「竞赛」再退化）
  const lexHits: string[] = []
  for (const word of ACTIVITY_LEXICON) {
    if (base.includes(word) && !lexHits.some((w) => w.includes(word))) lexHits.push(word)
  }
  const themeHits = THEME_LEXICON.filter((w) => base.includes(w))

  const titleG = grams(doc.title)
  const kindG = grams(doc.kind)
  const hlG = grams((doc.highlights ?? []).join(''))
  // 正文太大，只看前面一段：活动怎么写、有什么环节，通常在前 3000 字里就说完了
  const bodyG = grams((doc.body ?? '').slice(0, 3000))

  /** 一个词在四个字段里的加权覆盖率 */
  const scoreTerm = (term: string): { score: number; strong: boolean } => {
    const q = grams(term)
    if (!q.size) return { score: 0, strong: false }
    const tCov = coverage(q, titleG)
    const kCov = coverage(q, kindG)
    const hCov = coverage(q, hlG)
    const bCov = coverage(q, bodyG)
    const score = tCov * 58 + kCov * 34 + hCov * 30 + bCov * 12
    return { score, strong: tCov >= 0.6 || kCov >= 0.6 || hCov >= 0.6 }
  }

  const bestOf = (terms: string[]): { score: number; hit: string } => {
    let best = 0
    let hit = ''
    for (const term of terms) {
      const direct = scoreTerm(term)
      let score = direct.score
      // 同义词再试一次，打折计入——「比赛」和「竞赛」毕竟不是同一个词
      for (const syn of SYNONYMS[term] ?? []) {
        const s2 = scoreTerm(syn).score
        if (s2 * 0.78 > score) score = s2 * 0.78
      }
      if (score > best) {
        best = score
        hit = direct.strong ? term : ''
      }
    }
    return { score: best, hit }
  }

  const typeBest = lexHits.length ? bestOf(lexHits) : { score: 0, hit: '' }
  const themeBest = themeHits.length ? bestOf(themeHits) : { score: 0, hit: '' }

  /*
   * 两段合成：
   * - 只认出类型词 → 按类型的分走（「知识竞赛」就是要竞赛）
   * - 只认出主题词 → 打折走（「能吸引新生的活动」不是要「新生晚会」，
   *   是要「跟新生有关、值得办的活动」，范围更宽，分自然该低一档）
   * - 都有 → 类型为主、主题加成
   */
  let score = 0
  const hits: string[] = []
  if (typeBest.score > 0) {
    score = typeBest.score
    if (themeBest.score > 0) score = score * 0.82 + themeBest.score * 0.3
    if (typeBest.hit) hits.push(typeBest.hit)
    if (themeBest.hit) hits.push(themeBest.hit)
  } else if (themeBest.score > 0) {
    score = themeBest.score * 0.72
    if (themeBest.hit) hits.push(themeBest.hit)
  } else {
    // 既没有类型词也没有主题词：整句当关键词试一次，但不给高分
    const whole = scoreTerm(base)
    score = whole.score * 0.6
    if (whole.strong) hits.push(base)
  }

  // 一次都不在标题/类型/亮点里出现，只靠正文蹭到，不能算「相关」
  if (!hits.length && score < 25) return { score: 0, hits: [] }

  return { score: Math.round(clamp(score)), hits: [...new Set(hits)] }
}

