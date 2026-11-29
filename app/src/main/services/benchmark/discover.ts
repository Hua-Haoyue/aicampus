/**
 * 按学校去找公众号文章。
 *
 * 只有一条路：搜索引擎。微信没有开放的「按公众号列文章」接口，
 * 文章页要拿到 uin/key 才能翻历史列表，而这两个值每次会话都变。
 * 搜狗微信已经改成验证码拦截，必应和 360 不收录公众号正文。
 * 实测下来只有移动版百度还在正常返回，并且带完整 __biz/mid/idx/chksm。
 *
 * 这套东西的边界必须写在界面上：
 * - 一个出口 IP 大约能连查七八次，之后百度会 302 到图形验证码
 *   （wappass.baidu.com/static/captcha/tuxing_v2.html），整站静默返回空结果；
 * - 搜到的是「这个号被搜索引擎收录过的文章」，不是「它的全部文章」；
 *   早先以为一页十条就是上限，实测翻页照样有货（四页能到三十条上下、
 *   同号命中率约八成），所以现在每个号会往下翻几页——但翻页烧配额，
 *   一旦撞到验证码就先缩回一页；
 * - 想要「每一篇」还是只能走后台导出，搜索这条路的天花板是「被收录的那些」；
 * - 账号名是猜的，猜错就一条也搜不到，这不是故障。
 *
 * 所以这里的策略是：慢、少、可中断。宁可一次只查五六个账号，
 * 也不要为了「一次采完」把配额烧光、最后连一次都查不成。
 *
 * 这里踩过一个很贵的坑：百度被拦时不是返回错误码，而是 **302 到验证页**，
 * 响应仍是 200、正文只有 1.4KB，一条链接也没有。早先只在 HTML 里找
 * 「请输入验证码」字样，而验证页的标题写的是「百度安全验证」，匹配不上，
 * 于是整轮搜索被当成「这些号名都搜不到」——用户据此去改号名，
 * 越改越乱，还白白把配额烧光。判据必须是 **最终 URL 被重定向到 wappass**，
 * 这比在正文里找字样可靠得多。
 */

import type { DatabaseSync } from 'node:sqlite'
import type { BenchDiscoverResult } from '../../../shared/benchmark'
import { articleUrlKey } from '../../../shared/benchmark'
import {
  belongsToSchool,
  candidateAccounts,
  categoryOfOrg,
  findSchool,
  mergeAccounts
} from '../../../shared/schools'
import {
  enqueueArticle,
  knownAccountsOf,
  listProspects,
  markProspect,
  upsertProspects
} from '../../db/dao/benchmarkDao'

/** 移动版 UA。用桌面 UA 访问 m.baidu.com 会被重定向到 www，那条路三次必验证码 */
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** 一个窗口能连查的次数很少，默认只查最可能的这几个 */
export const DEFAULT_ACCOUNT_LIMIT = 5

/** 账号之间的停顿。太快会立刻触发限流，慢一点反而整体更快 */
const GAP_MIN_MS = 3500
const GAP_MAX_MS = 6500

/** 连续撞几次验证码就不再试了。这跟「搜不到」是两回事，必须分开处理 */
const BLOCK_BREAKER = 2

/**
 * 每个号往下翻几页。
 *
 * 之前这个文件写着「翻页拿不到更多」，那是错的：拿「同济大学法学院」实测，
 * 百度移动端 pn=0/10/20/30 各回 10 条，累计 40 条不重复，其中 31 条是同号。
 * 只翻第一页等于把八成文章留在了那里没捡。
 *
 * 代价是配额：一页一次请求，五六个号就是十几二十次，很容易撞验证码。
 * 所以这一轮只要被拦过一次，后面的号立刻缩回一页。
 */
const PAGES_PER_ACCOUNT = 3
const PAGE_STEP = 10

/**
 * 验证页的三种样子，都要认：
 * - 被 302 到 wappass（最硬的证据，优先看最终 URL）
 * - 标题「百度安全验证」
 * - 老版本页面上那句「请输入验证码」
 */
const BLOCK_MARK = /百度安全验证|请输入验证码|wappass\.baidu\.com|tuxing_v2|网络不给力/

/**
 * 正常结果页有 1.7MB 上下，验证页只有 1.4KB。留个宽松阈值当兜底：
 * 没有链接、正文又短得离谱，就该怀疑是被拦而不是真的没结果。
 */
const SHORT_PAGE_BYTES = 8000

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export interface DiscoverProgress {
  /** 第几个账号，从 1 开始 */
  current: number
  total: number
  account: string
  /** 一句话状态，直接显示给用户 */
  note: string
}

/** 搜索引擎返回的链接里常夹着 &quot;}} 这类残渣，取到第一个引号或尖括号为止 */
function cleanUrl(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&quot;[\s\S]*$/, '')
    .replace(/["'<>\s\\].*$/, '')
}

/**
 * 链接属于哪个号。__biz 在地址里是 URL 编码过的（`%3D%3D` 就是 `==`），
 * 不解码的话同一个号会被当成两个。
 */
function bizOfUrl(u: string): string {
  const m = /[?&]__biz=([^&#]+)/.exec(u)
  if (!m) return ''
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

interface SearchHits {
  links: string[]
  blocked: boolean
  error: string
  reason: string
  /** 实际打了几次请求，界面上「搜了几次」要按这个算，不然翻页等于白翻 */
  requests: number
}

/**
 * 搜一个号，顺带往下翻几页。
 *
 * 只在第一页认「主号」：结果里出现两次以上的 __biz 才算这个号自己的。
 * 翻到第三页时百度开始掺别校的同名栏目，不过滤就等着库里多出一堆
 * 「XX 大学法学院」的稿子挂在同济名下——用户点开就发现不对。
 */
async function searchAccount(account: string, pages = PAGES_PER_ACCOUNT): Promise<SearchHits> {
  // 账号名必须加引号做短语匹配。
  // 不加引号时「上海科技大学学生会」会被拆成三个词去配，
  // 返回的全是别校的「学生会」稿子——实测 25 篇里只有 4 篇是上科大的。
  // 加了引号，返回的就都是这个号自己的文章，条数少但一条是一条。
  const word = `site:mp.weixin.qq.com "${account}"`
  const seen = new Set<string>()
  /** 空集合 = 不过滤（第一页自己就是散的，说明这次搜索本来就不准） */
  let keepBiz = new Set<string>()
  let requests = 0

  for (let page = 0; page < Math.max(1, pages); page++) {
    if (page > 0) await sleep(GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS))
    const url =
      `https://m.baidu.com/s?word=${encodeURIComponent(word)}` + (page ? `&pn=${page * PAGE_STEP}` : '')
    let html = ''
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': MOBILE_UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-CN,zh;q=0.9'
        }
      })
      requests += 1
      // 被拦截时不会报错，只会把人 302 到验证页。最终 URL 是这里最可信的信号，
      // 因为结果页自己的脚本里也带着 wappass 的域名，在正文里找不到区分度。
      const finalUrl = res.url || url
      if (!res.ok) {
        return { links: [...seen], blocked: false, error: `搜索返回 ${res.status}`, reason: '', requests }
      }
      if (/wappass\.baidu\.com|\/captcha\/|tuxing/i.test(finalUrl)) {
        // 把正文读掉再返回，别让连接悬着
        await res.text().catch(() => '')
        return { links: [...seen], blocked: true, error: '', reason: '被重定向到百度验证页', requests }
      }
      html = await res.text()
    } catch (error) {
      return {
        links: [...seen],
        blocked: false,
        error: (error as Error).message.slice(0, 80),
        reason: '',
        requests
      }
    }

    const raw = [...html.matchAll(/https?:\/\/mp\.weixin\.qq\.com\/s\?[^"' <>\\]*/g)].map((m) =>
      cleanUrl(m[0])
    )
    const links = [...new Set(raw)].filter((u) => !!articleUrlKey(u))

    // 一条链接都没有时的两种可能：真的没收录，或者页面被换成了拦截页。
    // 正文里有验证码字样、或短得不像结果页，都算后者——宁可误判成被拦
    // （等一会儿再试），也不要误判成「号名不对」（用户会去改一个本来正确的名字）。
    if (links.length === 0 && seen.size === 0) {
      if (BLOCK_MARK.test(html)) {
        return { links: [], blocked: true, error: '', reason: '页面是验证码', requests }
      }
      if (html.length < SHORT_PAGE_BYTES) {
        return { links: [], blocked: true, error: '', reason: `返回页只有 ${html.length} 字节`, requests }
      }
    }

    if (page === 0) {
      const count = new Map<string, number>()
      for (const l of links) {
        const b = bizOfUrl(l)
        if (b) count.set(b, (count.get(b) ?? 0) + 1)
      }
      const main = [...count.entries()].filter(([, n]) => n >= 2)
      // 主号超过三个，说明这词儿本身就散（比如只写了校名），别硬筛
      if (main.length > 0 && main.length <= 3) keepBiz = new Set(main.map(([b]) => b))
    }

    let fresh = 0
    for (const l of links) {
      if (keepBiz.size > 0 && !keepBiz.has(bizOfUrl(l))) continue
      if (seen.has(l)) continue
      seen.add(l)
      fresh += 1
    }
    // 翻到某一页一条新的都没有，后面只会更少，不必再烧配额
    if (page > 0 && fresh === 0) break
  }

  return { links: [...seen], blocked: false, error: '', reason: '', requests }
}

/**
 * 按学校去找文章并入库。
 *
 * accounts 传空时用命名套路生成前若干个；传了就用传的（用户可能知道花名）。
 * 每查一个账号就往库里落一批，中途被拦也不会把已经拿到的丢掉。
 */
export async function discoverSchool(
  db: DatabaseSync,
  input: {
    school: string
    accounts?: string[]
    limit?: number
    onProgress?: (p: DiscoverProgress) => void
  }
): Promise<BenchDiscoverResult> {
  const school = input.school.trim()
  if (!school) throw new Error('没指定学校')

  const limit = Math.min(Math.max(input.limit ?? DEFAULT_ACCOUNT_LIMIT, 1), 12)
  // 查证过的号排在前面：配额只够搜四五次，先搜确定存在的，
  // 剩下的名额再留给按套路猜的。
  // 但「记过的号」要过一遍归属校验：旧版把外校号（东林林院团委）、
  // 中学号（上海市建青实验学校）错记到过目标学校名下，不清掉会一直采它们。
  const known = knownAccountsOf(db, school).filter((n) => belongsToSchool(n, school))
  const accounts = (input.accounts?.length
    ? input.accounts.map((a) => a.trim()).filter(Boolean)
    : mergeAccounts(known, candidateAccounts(findSchool(school)))
  ).slice(0, limit)

  // 记下这一轮打算找谁，界面上才有「找过没有、找到没有」的账
  upsertProspects(
    db,
    school,
    accounts.map((name) => ({ name, category: categoryOfOrg(name) }))
  )

  let requests = 0
  let accepted = 0
  let duplicated = 0
  let accountsHit = 0
  let blockedStreak = 0
  let blockedCount = 0
  let blocked = false

  for (const [index, account] of accounts.entries()) {
    input.onProgress?.({
      current: index + 1,
      total: accounts.length,
      account,
      note: '正在搜索'
    })

    // 这一轮已经被拦过就不要继续翻页了：剩下的配额留着把别的号搜一遍，
    // 比在一个号上多啃两条更有用。
    const pages = blockedCount > 0 ? 1 : PAGES_PER_ACCOUNT
    const result = await searchAccount(account, pages)
    requests += result.requests

    if (result.blocked) {
      blockedStreak += 1
      blockedCount += 1
      markProspect(db, school, account, {
        status: 'blocked',
        hitCount: 0,
        note: `撞上百度验证码（${result.reason || '未说明'}）`
      })
      input.onProgress?.({
        current: index + 1,
        total: accounts.length,
        account,
        note: '被百度验证码拦下，不是号名的问题'
      })
      if (blockedStreak >= BLOCK_BREAKER) {
        blocked = true
        break
      }
      // 被拦了还接着搜只会把冷却时间拖得更长，先歇一口。
      // 已经搜到最后一个号就不必歇了——后面没有请求，等这 20 秒纯是白等。
      if (index < accounts.length - 1) await sleep(20000 + Math.random() * 10000)
      continue
    }
    blockedStreak = 0

    // 顺序很重要：先看拿到没拿到，再看有没有报错。
    // 翻页时第三页超时不该把前两页已经到手的东西一起扔掉。
    if (result.links.length > 0) {
      accountsHit += 1
      let fresh = 0
      for (const url of result.links) {
        const key = articleUrlKey(url)
        if (!key) continue
        const added = enqueueArticle(db, { urlKey: key, url, sourceId: null, hintSchool: school })
        if (added) {
          accepted += 1
          fresh += 1
        } else {
          duplicated += 1
        }
      }
      markProspect(db, school, account, {
        status: 'found',
        hitCount: result.links.length,
        note: fresh ? `新入队 ${fresh} 篇` : '都已在本库中'
      })
    } else if (result.error) {
      markProspect(db, school, account, { status: 'empty', hitCount: 0, note: result.error })
    } else {
      markProspect(db, school, account, {
        status: 'empty',
        hitCount: 0,
        note: '没搜到文章，可能这个号不叫这个名字'
      })
    }

    input.onProgress?.({
      current: index + 1,
      total: accounts.length,
      account,
      note: result.links.length
        ? `拿到 ${result.links.length} 条链接（${result.requests} 次搜索）`
        : '这个号没搜到'
    })

    if (index < accounts.length - 1) await sleep(GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS))
  }

  /*
   * 一个号都没成、中途又被拦过，这一轮就不算「搜了但没结果」。
   *
   * 只查一个号时，blockedStreak 永远到不了 2，早先的写法会让 blocked 停在 false：
   * 于是批量补采一路往下跑，二十来所学校全被拦，每所都报「没搜到新文章」，
   * 用户被引去改号名——改的还是本来正确的名字。这里把结论收正：
   * 零命中且有拦截，就报被拦。
   */
  if (!blocked && blockedCount > 0 && accountsHit === 0) blocked = true

  const message = blocked
    ? '百度要求图形验证码，这一轮提前收工——是搜索引擎在拦，不是号名不对。' +
      '过 20–30 分钟再点一次；要一次拿全，用「扫码全量导出」。'
    : blockedCount
      ? `这一轮有 ${blockedCount} 次被百度拦下，结果不完整，过一会儿再补。${
          accountsHit ? `已入队 ${accepted} 篇。` : ''
        }`
      : accountsHit === 0
        ? '这几个账号名都没搜到文章。可以手动改账号名再试，或者直接粘链接导入。'
        : `搜了 ${accountsHit} 个账号，新入队 ${accepted} 篇。`

  return { requests, accepted, duplicated, accountsHit, blocked, message }
}

/** 这一轮找过的账号清单，带各自的成败，用户据此决定下次改哪个名字 */
export function prospectsOf(db: DatabaseSync, school?: string): ReturnType<typeof listProspects> {
  return listProspects(db, school)
}
