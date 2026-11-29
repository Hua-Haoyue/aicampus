/*
 * 按校名把「官方大号」找出来，建源，后面才能挖它的合集。
 *
 * 背景（2026-11-28 实测，别再重复试）：
 * - 别的学校篇数少，不是「没扫合集」，是**库里根本没有它们的官方号**。
 *   复旦 886 篇来自「复旦大学」一个号的 14 本合集；东华库里 8 个源没有一个是
 *   「东华大学」本人，于是合集一个也挖不到。
 * - 微信后台那条路要账号有权限（这个号没有），合集是唯一免登录的量产通道，
 *   而合集只挂在号的下面 —— 所以先得把号找对。
 *
 * 找号只有百度一条路（site:mp.weixin.qq.com "校名"），一个出口 IP 大约七八次
 * 就 302 到验证页；文章页抓多了微信自己也会甩 17KB 的验证页。所以：
 * 结果一律缓存、一页一次、失败就停，别硬顶。
 *
 * 用法：
 *   node scripts/hunt-official.cjs 东华大学 同济大学          # 只查，不写库
 *   node scripts/hunt-official.cjs 东华大学 --apply          # 认准了就建源
 *   node scripts/hunt-official.cjs 东华大学 --pages 2 --apply
 */
const fs = require('fs')
const path = require('path')
const { DatabaseSync } = require('node:sqlite')

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const ROOT = path.resolve(__dirname, '../..')
const CACHE = path.join(ROOT, '.tmp/baidu-cache')
const DB = 'C:/Users/1/AppData/Roaming/ZhiShu/zhishu.db'

fs.mkdirSync(CACHE, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const pagesArg = args.indexOf('--pages')
const PAGES = pagesArg >= 0 ? Math.max(1, Number(args[pagesArg + 1]) || 1) : 1
const schools = args.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a))

function cleanUrl(raw) {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&quot;[\s\S]*$/, '')
    .replace(/["'<>\s\\].*$/, '')
}

function bizOf(u) {
  const m = /[?&]__biz=([^&#]+)/.exec(u)
  if (!m) return ''
  try {
    return decodeURIComponent(m[1])
  } catch {
    return m[1]
  }
}

/** 校名主干：去掉「大学/学院/上海」，用来判断号名是不是这所学校的 */
function coreOf(school) {
  return school.replace(/(大学|学院|学校)/g, '').replace(/^上海/, '').trim()
}

async function baiduPage(school, page) {
  const file = path.join(CACHE, `${school}-${page}.json`)
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'))
  const word = `site:mp.weixin.qq.com "${school}"`
  const url = `https://m.baidu.com/s?word=${encodeURIComponent(word)}` + (page ? `&pn=${page * 10}` : '')
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    },
    redirect: 'follow'
  })
  const html = await res.text()
  const blocked =
    /wappass\.baidu\.com|\/captcha\/|tuxing/i.test(res.url) ||
    (html.length < 8000 && /百度安全验证|请输入验证码/.test(html))
  const links = [
    ...new Set([...html.matchAll(/https?:\/\/mp\.weixin\.qq\.com\/s\?[^"' <>\\]*/g)].map((m) => cleanUrl(m[0])))
  ]
  const out = { school, page, blocked, bytes: html.length, at: new Date().toISOString(), links }
  fs.writeFileSync(file, JSON.stringify(out))
  return out
}

/** 打开一篇文章，读出公众号名 + 合集 id。被拦时返回 blocked */
async function inspectArticle(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://mp.weixin.qq.com/' },
    signal: AbortSignal.timeout(25000),
    redirect: 'follow'
  })
  const html = await res.text()
  if (html.length < 60000) return { blocked: true, bytes: html.length, nickname: '', albumIds: [] }
  const nick =
    (html.match(/id="js_name"[^>]*>([^<]{1,40})</) || [])[1] ||
    (html.match(/var\s+nickname\s*=\s*"([^"]*)"/) || [])[1] ||
    (html.match(/"nick_name"\s*:\s*"([^"]*)"/) || [])[1] ||
    ''
  const albumIds = [...new Set([...html.matchAll(/album_id["'\s:=]{0,6}(\d{10,25})/g)].map((m) => m[1]))]
  return { blocked: false, bytes: html.length, nickname: nick.trim(), albumIds }
}

async function main() {
  if (!schools.length) {
    console.log('用法：node scripts/hunt-official.cjs 东华大学 [--pages 2] [--apply]')
    return
  }
  const db = new DatabaseSync(DB)
  const known = db.prepare('select gh_id, name, school from bench_source').all()
  const haveBiz = new Set(known.map((r) => r.gh_id).filter(Boolean))
  const haveName = new Set(known.map((r) => `${r.name}@${r.school}`))

  for (const school of schools) {
    console.log(`\n========== ${school} ==========`)
    const links = []
    for (let p = 0; p < PAGES; p += 1) {
      const r = await baiduPage(school, p)
      console.log(`  百度第 ${p + 1} 页：${r.links.length} 条链接${r.blocked ? '（被验证码拦下）' : ''}`)
      if (r.blocked) break
      links.push(...r.links)
      if (p < PAGES - 1) await sleep(3500 + Math.random() * 2500)
    }
    const uniq = [...new Set(links)]
    const count = new Map()
    for (const u of uniq) {
      const b = bizOf(u)
      if (b) count.set(b, (count.get(b) || 0) + 1)
    }
    if (!count.size) {
      console.log('  没拿到任何号。百度被拦就换个网络再试；真没收录才会是 0。')
      continue
    }
    const ranked = [...count].sort((a, b) => b[1] - a[1])
    console.log(`  ${uniq.length} 条链接，${ranked.length} 个号：`)
    for (const [b, n] of ranked) console.log(`    ${String(n).padStart(2)} 次  ${b}${haveBiz.has(b) ? '  ←已在库里' : ''}`)

    // 只认出现≥2次的头一号：出现一次的多半是转发/引用的别家号
    const top = ranked.filter(([, n]) => n >= 2).slice(0, 3)
    if (!top.length) {
      console.log('  没有哪个号出现两次以上，判断不了主号。')
      continue
    }
    for (const [biz] of top) {
      const sample = uniq.find((u) => bizOf(u) === biz)
      const info = await inspectArticle(sample).catch((e) => ({ blocked: true, bytes: 0, err: e.message }))
      if (info.blocked) {
        console.log(`  ${biz} 的文章页被微信拦了（${info.bytes} 字节），认不出号名。换网络再试。`)
        continue
      }
      const core = coreOf(school)
      const belongs = info.nickname.includes(core) || info.nickname.includes(school)
      console.log(
        `  ${biz} → 「${info.nickname}」${belongs ? ' ✓ 像本校' : ' ✗ 不像本校'}，` +
          `合集 ${info.albumIds.length} 本${haveBiz.has(biz) ? '（已在库）' : ''}`
      )
      if (!belongs) continue
      if (haveName.has(`${info.nickname}@${school}`)) {
        console.log('    库里已有同名源，跳过')
        continue
      }
      if (!apply) {
        console.log('    （试运行，没写库。加 --apply 就建源）')
        continue
      }
      const info2 = db
        .prepare("INSERT INTO bench_source (gh_id, name, school, category) VALUES (?, ?, ?, 'other')")
        .run(biz, info.nickname, school)
      console.log(`    已建源 id=${Number(info2.lastInsertRowid)}，它的合集要再跑一遍「找合集」`)
      haveName.add(`${info.nickname}@${school}`)
      haveBiz.add(biz)
    }
    await sleep(2000)
  }

  if (!apply) console.log('\n（全部是试运行，库没动。确认无误后加 --apply）')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
