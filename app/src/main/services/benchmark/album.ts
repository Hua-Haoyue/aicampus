/**
 * 公众号「合集」采集通道。
 *
 * 为什么要有这一条：到 2026-11，找新文章的三条路都断了。
 * - 百度 site:mp.weixin.qq.com 实测返回「抱歉，未找到相关结果」（连 site:qq.com 都是 0 条），
 *   说明 site: 语法对公众号索引已经失效；
 * - 搜狗微信检索对普通出口 IP 返回空响应（HTTP 200 + 0 字节，服务端是 stgw），
 *   换 UA、先取 cookie、走可见窗口都一样；
 * - 公众号历史页 profile_ext 一律「请在微信客户端打开链接」，getmsg 返回 no session。
 *
 * 合集接口是唯一还开着的口子：
 *   /mp/appmsgalbum?action=getalbum&__biz=…&album_id=…&count=20&f=json
 * 不吃登录态，返回整本合集的文章列表，每条都带规范地址（__biz/mid/idx/sn），
 * 正好是 articleUrlKey 需要的形态，可以直接入队、后面统一采正文。
 *
 * 覆盖率的实话：只有「作者自己建了合集」的号才有，一篇普通推文未必属于任何合集。
 * 实测 50 个校园号里 10 个有合集、16 本、合计三百来篇。所以它补的是「系列报道」
 * 这一类（迎新、讲座、表彰），不是「某号的全部历史」。
 *
 * 因为要拿文章页当探针（一页 4MB），这里刻意做成：每个源只探一篇、探过就记时间、
 * 隔几天才重探。宁可慢一点，也不要把用户带宽当免费的。
 */

import type { DatabaseSync } from 'node:sqlite'
import { articleUrlKey } from '../../../shared/benchmark'
import {
  albumScanTargets,
  enqueueArticle,
  knownAlbumKeys,
  markAlbumExpanded,
  markAlbumScanned,
  pendingAlbums,
  saveAlbum
} from '../../db/dao/benchmarkDao'

/** 普通 iPhone Safari UA。别换成 MicroMessenger：带微信标识时文章页会走「在微信中打开」分支 */
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** 合集每页固定 10 条（count=20 也只给 10），翻页靠 begin_msgid + begin_itemidx */
const ALBUM_PAGE_SIZE = 10

/** 一本合集最多翻多少页。200 篇足够覆盖一个系列的全程，再多就是在啃别人的历史库了 */
export const ALBUM_MAX_PAGE = 20

/**
 * 正常文章页 3MB 往上。低于这个数只可能是微信的验证页/错误页——
 * 它不是 4xx，就是 200 + 一小段 HTML，不按字节数看会当成「这号没内容」。
 */
const BLOCK_MIN_BYTES = 200_000

/** 两次请求之间歇一下。这个接口没有验证码，但也没必要把人家打疼 */
const GAP_MS = 300

export interface AlbumArticle {
  title: string
  url: string
  publishedAt: string | null
}

export interface AlbumRef {
  biz: string
  albumId: string
  /** 合集名，来自 getalbum 的 base_info；探针阶段只知道 id */
  title: string
}

export interface AlbumMineProgress {
  current: number
  total: number
  account: string
  note: string
}

export interface AlbumMineOptions {
  school?: string
  /** 这次最多探几个源 */
  maxSources?: number
  /** 每本合集最多翻几页 */
  maxPages?: number
  /** 多少天内探过就跳过 */
  rescanDays?: number
  onProgress?: (p: AlbumMineProgress) => void
  shouldStop?: () => boolean
}

export interface AlbumMineResult {
  /** 实际探了几个号 */
  sources: number
  /** 这次新发现的合集本数 */
  albumsFound: number
  /** 实际拉到条目的合集本数 */
  albumsRead: number
  /** 新入队的文章数 */
  added: number
  /** 库里已有的重复条目 */
  duplicated: number
  /** 探针或合集请求失败次数 */
  failed: number
  message: string
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function getText(url: string, timeoutMs = 20000): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://mp.weixin.qq.com/' },
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.text()
}

/**
 * 从文章页 HTML 里挖出「__biz + album_id」。
 *
 * 合集在页面里有两种出现形态：头部「合集」标签带 album_id，正文尾部的合集卡片
 * 也带一遍；用全局匹配去重，不假设只有一处。
 */
export function extractAlbumRefs(html: string): { biz: string; albumIds: string[] } {
  const biz =
    (html.match(/var\s+biz\s*=\s*"([^"]+)"/) || html.match(/[?&]__biz=([A-Za-z0-9=]+)/) || [])[1] ?? ''
  const ids = new Set<string>()
  for (const m of html.matchAll(/album_id["'\s:=]{0,6}(\d{10,25})/g)) ids.add(m[1])
  return { biz, albumIds: [...ids] }
}

interface AlbumPage {
  title: string
  items: AlbumArticle[]
  continueFlag: boolean
  lastMsgid: string
  lastItemidx: string
}

function parseAlbumJson(text: string): AlbumPage | null {
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }
  const resp = json?.getalbum_resp
  if (!resp || !Array.isArray(resp.article_list)) return null
  const items: AlbumArticle[] = []
  for (const raw of resp.article_list) {
    const url = typeof raw?.url === 'string' ? raw.url : ''
    if (!articleUrlKey(url)) continue
    const seconds = Number(raw?.create_time)
    items.push({
      title: typeof raw?.title === 'string' ? raw.title : '',
      url,
      publishedAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null
    })
  }
  const last = resp.article_list[resp.article_list.length - 1] ?? {}
  return {
    title: typeof resp?.base_info?.title === 'string' ? resp.base_info.title : '',
    items,
    continueFlag: String(resp?.continue_flag ?? '0') === '1',
    lastMsgid: String(last?.msgid ?? ''),
    lastItemidx: String(last?.itemidx ?? '')
  }
}

/** 列一本合集。翻页游标用「上一页最后一条」的 msgid + itemidx，缺一个都会被当成从头发 */
export async function listAlbumArticles(
  biz: string,
  albumId: string,
  maxPages = ALBUM_MAX_PAGE
): Promise<{ title: string; items: AlbumArticle[] }> {
  const out: AlbumArticle[] = []
  let title = ''
  let cursor = ''
  for (let page = 0; page < maxPages; page += 1) {
    const base =
      'https://mp.weixin.qq.com/mp/appmsgalbum?action=getalbum' +
      `&__biz=${encodeURIComponent(biz)}&album_id=${albumId}` +
      `&count=${ALBUM_PAGE_SIZE * 2}&f=json`
    const page0 = parseAlbumJson(await getText(cursor ? `${base}${cursor}` : base))
    if (!page0) break
    if (page0.title) title = page0.title
    out.push(...page0.items)
    if (!page0.continueFlag || !page0.lastMsgid) break
    cursor = `&begin_msgid=${page0.lastMsgid}&begin_itemidx=${page0.lastItemidx}`
    await sleep(GAP_MS)
  }
  // 同一本合集里偶有重复（改过标题重发），按 url key 去重
  const seen = new Set<string>()
  const items = out.filter((item) => {
    const key = articleUrlKey(item.url)
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { title, items }
}

/**
 * 探一批源，把新合集里的文章全部入队。
 *
 * 只入队不采正文：正文由「跑完队列」统一处理。这样这一轮很快（纯 HTTP、几秒），
 * 也不会因为某篇正文打不开就把整轮卡住。
 */
export async function mineAlbums(db: DatabaseSync, options: AlbumMineOptions = {}): Promise<AlbumMineResult> {
  const targets = albumScanTargets(db, {
    school: options.school,
    days: options.rescanDays ?? 7,
    limit: options.maxSources ?? 60
  })
  const known = knownAlbumKeys(db)
  const maxPages = Math.min(Math.max(options.maxPages ?? ALBUM_MAX_PAGE, 1), ALBUM_MAX_PAGE)

  let sources = 0
  let albumsFound = 0
  let albumsRead = 0
  let added = 0
  let duplicated = 0
  let failed = 0

  for (const [index, target] of targets.entries()) {
    if (options.shouldStop?.()) break
    sources += 1
    options.onProgress?.({
      current: index + 1,
      total: targets.length,
      account: target.name,
      note: '正在从它的文章里找合集'
    })

    /*
     * 探针必须分清「这号没有合集」和「微信把我们拦了」。
     *
     * 11-28 实测：文章页抓了二十来次之后，微信不再报错，而是回一个 200 的
     * 17KB 验证页。extractAlbumRefs 在那种页面上当然什么都找不到，于是被判成
     * 「这个号没挂合集」，还顺手 markAlbumScanned 钉死一周——真正有合集的号
     * 就这样被错过了，而且一句提示都没有。正常文章页 3MB 往上、一定带 var biz，
     * 拿这两个当判据，宁可重探一次，也不要静默跳过。
     */
    let html = ''
    try {
      html = await getText(target.url)
    } catch {
      failed += 1
      // 探针失败不算「探过了」：下次还该重试，否则一次网络抖动就把这个源钉死一周
      continue
    }
    if (html.length < BLOCK_MIN_BYTES || !/var\s+biz/.test(html)) {
      failed += 1
      options.onProgress?.({
        current: index + 1,
        total: targets.length,
        account: target.name,
        note: `文章页只有 ${Math.round(html.length / 1024)}KB，被微信拦了，跳过（明天再试）`
      })
      continue
    }

    const refs = extractAlbumRefs(html)
    if (!refs.biz || !refs.albumIds.length) {
      markAlbumScanned(db, target.id)
      continue
    }

    for (const albumId of refs.albumIds) {
      if (options.shouldStop?.()) break
      const key = `${refs.biz}:${albumId}`
      if (known.has(key)) continue
      known.add(key)
      albumsFound += 1

      options.onProgress?.({
        current: index + 1,
        total: targets.length,
        account: target.name,
        note: '正在读合集条目'
      })

      let album
      try {
        album = await listAlbumArticles(refs.biz, albumId, maxPages)
      } catch {
        failed += 1
        continue
      }
      if (!album.items.length) continue
      albumsRead += 1

      let fresh = 0
      for (const item of album.items) {
        const urlKey = articleUrlKey(item.url)
        if (!urlKey) continue
        const ok = enqueueArticle(db, {
          urlKey,
          url: item.url,
          sourceId: target.id,
          hintSchool: target.school,
          title: item.title,
          publishedAt: item.publishedAt
        })
        if (ok) {
          added += 1
          fresh += 1
        } else {
          duplicated += 1
        }
      }

      saveAlbum(db, {
        biz: refs.biz,
        albumId,
        title: album.title,
        sourceId: target.id,
        school: target.school,
        articleTotal: album.items.length
      })

      options.onProgress?.({
        current: index + 1,
        total: targets.length,
        account: target.name,
        note: `${album.title || '合集'}：${fresh ? `新入队 ${fresh} 篇` : '都已在库里'}`
      })
      await sleep(GAP_MS)
    }

    markAlbumScanned(db, target.id)
    await sleep(GAP_MS)
  }

  const message =
    sources === 0
      ? '没有要探的号：这批源都是最近探过的，过几天再来看看'
      : albumsFound === 0
        ? `探了 ${sources} 个号，都没挂合集。这类号只能用「导入链接」补。`
        : `探了 ${sources} 个号，发现 ${albumsFound} 本合集，` +
          (added ? `新入队 ${added} 篇（${duplicated} 篇已在库里），正文点「跑完队列」采。` : `这 ${duplicated} 篇都已在库里。`)

  return { sources, albumsFound, albumsRead, added, duplicated, failed, message }
}

/**
 * 从文章地址里取 __biz。合集标签偶尔只写 album_id，就用本文所属号的 biz 顶上。
 *
 * 字符集必须带上 %：__biz 是 base64，末尾的 == 在地址栏里会被编码成 %3D%3D，
 * 只认 [A-Za-z0-9=] 的话会在 % 前面截断，拿到一个缺了 == 的 biz。
 * 那个字符串看起来没什么问题，只是拿去查合集时永远返回空——最难查的那种错。
 */
export function bizFromUrl(url: string): string {
  const raw = /[?&]__biz=([A-Za-z0-9%=]+)/.exec(url)?.[1] ?? ''
  if (!raw) return ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export interface ExpandResult {
  /** 实际展开的合集本数 */
  albums: number
  added: number
  duplicated: number
  failed: number
}

/**
 * 把「已知但没读过的合集」读一遍，条目入队。
 *
 * 这些合集是采正文时顺手撞见的（挂在 FetchOutcome.albums 上，由 DAO 的 noteAlbumRef 登记），
 * 所以这一轮不需要任何探针，也不需要客户多点一次按钮——纯 HTTP，一本合集几十条。
 *
 * 和 mineAlbums 的分工：
 * - mineAlbums 是「主动去挖」，每个号下一整页文章当探针找 album_id；
 * - 这里是「顺手捡起来的」，成本几乎为零，所以可以在每次采集之后自动跑。
 */
export async function expandPendingAlbums(
  db: DatabaseSync,
  options: {
    maxAlbums?: number
    maxPages?: number
    onProgress?: (p: AlbumMineProgress) => void
    shouldStop?: () => boolean
  } = {}
): Promise<ExpandResult> {
  const maxAlbums = Math.min(Math.max(options.maxAlbums ?? 5, 1), 30)
  const maxPages = Math.min(Math.max(options.maxPages ?? ALBUM_MAX_PAGE, 1), ALBUM_MAX_PAGE)
  const list = pendingAlbums(db, maxAlbums)

  // 合集行上记的 source_id 可能已经不存在了——用户在「数据体检」里清掉那个号之后，
  // bench_album 里的行还留着。拿这个 id 去入队会撞 bench_article.source_id 的外键，
  // 一条合集里几十篇会全部插入失败。先探一遍存在性，失效就退回 null（不挂源）。
  const aliveSources = new Set(
    (db.prepare('SELECT id FROM bench_source').all() as unknown as { id: number }[]).map((r) => r.id)
  )
  const liveSource = (id: number | null): number | null =>
    id != null && aliveSources.has(id) ? id : null

  let albums = 0
  let added = 0
  let duplicated = 0
  let failed = 0

  for (const [index, item] of list.entries()) {
    if (options.shouldStop?.()) break
    options.onProgress?.({
      current: index + 1,
      total: list.length,
      account: item.school,
      note: `展开合集「${item.title || item.albumId}」`
    })

    let album
    try {
      album = await listAlbumArticles(item.biz, item.albumId, maxPages)
    } catch {
      failed += 1
      // 失败不记账：下次采集还会再撞见它，那时候重试比现在死等更划算
      continue
    }

    // 拉回来了但一条有效链接都没有（合集被作者清空、或 id 已失效）。
    // 标成 -1 而不是 0，否则它永远挂在「待展开」里，每轮都被重试一次。
    markAlbumExpanded(db, item.biz, item.albumId, album.items.length, album.title)
    albums += 1

    let fresh = 0
    for (const a of album.items) {
      const urlKey = articleUrlKey(a.url)
      if (!urlKey) continue
      const ok = enqueueArticle(db, {
        urlKey,
        url: a.url,
        sourceId: liveSource(item.sourceId),
        hintSchool: item.school,
        title: a.title,
        publishedAt: a.publishedAt
      })
      if (ok) {
        added += 1
        fresh += 1
      } else {
        duplicated += 1
      }
    }

    options.onProgress?.({
      current: index + 1,
      total: list.length,
      account: item.school,
      note: `${album.title || item.title || '合集'}：${fresh ? `新入队 ${fresh} 篇` : '都已在库里'}`
    })
    await sleep(GAP_MS)
  }

  return { albums, added, duplicated, failed }
}
