/*
 * 找号工具 —— 按校名把该校的「官方大号」找出来。
 *
 * 为什么需要这个工具：
 *   别的学校篇数少，不是「没扫合集」，是库里根本没有它们的官方号。
 *   复旦 1002 篇来自「复旦大学」一个号的十几本合集；东华库里 8 个源没有一个是
 *   「东华大学」本人，于是合集一本也挖不到。合集是免登录唯一的量产通道，而合集
 *   只挂在号下面 —— 所以先得把号找对。
 *
 * 为什么让多个人分别跑：
 *   微信和百度都是按出口 IP 拦的（一台电脑一个 IP）。一个人跑三个学校就被拦，
 *   换一个人、换一个网络就是干净的。所以这个工具做得极简：读 schools.txt，
 *   逐个查，拿到结果就写文件，一旦被拦立刻停 —— 不硬顶，硬顶只会把 IP 烧得更死。
 *
 * 为什么要缓存 results.json：
 *   今天被拦了、明天换个网络接着跑，已经查过的学校不能重查（重查就是重烧一遍
 *   IP）。工具启动时自动跳过状态为 ok 的学校。
 *
 * 用法（双击 找号.cmd 即可）：
 *   1. 改 schools.txt：只留分给你的那几行
 *   2. 双击 找号.cmd
 *   3. 跑完把桌面上的「找号结果-xxx.txt」发回来
 */
const fs = require('fs')
const path = require('path')
const os = require('os')

const HERE = __dirname
const CACHE = path.join(HERE, 'cache')
const RESULTS = path.join(HERE, 'results.json')
const SCHOOLS_FILE = path.join(HERE, 'schools.txt')

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/*
 * 正常微信文章页 3MB 往上；被拦时不是 4xx，而是 200 加一小段验证页（实测 17KB）。
 * 不按字节数看，会把「被拦」当成「这号没有内容」，然后白跑一整天。
 */
const BLOCK_MIN_BYTES = 150_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const argv = process.argv.slice(2)
const FORCE = argv.includes('--force') // 重查已完成的学校
const PAGES = (() => {
  const i = argv.indexOf('--pages')
  return i >= 0 ? Math.max(1, Math.min(3, Number(argv[i + 1]) || 1)) : 1
})()

fs.mkdirSync(CACHE, { recursive: true })

/* ---------------- 网络 ---------------- */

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

/*
 * 校名主干：去掉「大学/学院/学校」，用来判断号名是不是这所学校的。
 *
 * 这里有两个必须挡住的情况，都是实测踩出来的：
 *  - 「上海大学」去掉「大学」只剩「上海」，而 includes('') 对任何字符串都成立，
 *    结果「体育考研资料库」被判成了上海大学的号。空串、太短、纯地名一律不许当主干。
 *  - 不要把开头的「上海」再剥一层。剥了「上海交通大学」就剩「交通」，
 *    而「交通」会撞上交通银行、交通广播。留着「上海交通」反而更准。
 */
const GENERIC_CORE = new Set(['上海', '北京', '中国', '华东', '华南', '华北', '华中', '全国'])

/*
 * 简称表。
 *
 * 光比全名不够用：上海大学的号大量叫「上大XXX」，上海交大叫「交大XXX」，
 * 华东政法叫「华政XXX」。只认全名会把它们全判成「不像」，然后结论变成
 * 「这所学校没有号」——而实际上号就在那儿，只是名字短。
 *
 * 简称只用来判「是不是本校的号」，判「是不是主号」仍然只认全名完全一致。
 */
const ALIAS = {
  上海大学: ['上大'],
  上海交通大学: ['交大', '上海交大'],
  同济大学: ['同济'],
  华东政法大学: ['华政'],
  上海理工大学: ['上理'],
  华东理工大学: ['华理'],
  华东师范大学: ['华师大', '华东师大'],
  上海工程技术大学: ['工程大', '工程技术大学'],
  上海中医药大学: ['上中医', '中医药大学'],
  上海电力大学: ['上电', '电力大学'],
  上海体育大学: ['上体', '体育大学'],
  上海政法学院: ['上政', '政法学院'],
  东华大学: ['东华'],
  上海科技大学: ['上科大'],
  上海财经大学: ['上财']
}

function aliasesOf(school) {
  return (ALIAS[school] || []).filter((a) => a.length >= 2)
}

function coreOf(school) {
  const core = school.replace(/(大学|学院|学校)/g, '').trim()
  if (core.length < 3 || GENERIC_CORE.has(core)) return ''
  return core
}

/** 招生、就业、校友会这些是子号，不是本校主号，标出来方便挑 */
function kindOf(nickname, school) {
  if (nickname === school) return 'main'
  if (/(招生|就业|招聘|校友|图书馆|档案馆|后勤|保卫|工会|离退休)/.test(nickname)) return 'sub'
  if (/(团委|研究生|学生会|本科|教务处|宣传部|青年)/.test(nickname)) return 'sub'
  return 'other'
}

/**
 * 百度的这一页结果。
 * 有缓存就读缓存 —— 重跑一次不该再烧一遍 IP。
 */
async function baiduPage(school, page) {
  const file = path.join(CACHE, `${school}-${page}.json`)
  if (fs.existsSync(file)) {
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'))
      // 被拦的结果不缓存，否则这一天就再也查不了这个学校了
      if (!cached.blocked) return cached
      fs.unlinkSync(file)
    } catch {
      /* 缓存坏了就当没有 */
    }
  }
  const word = `site:mp.weixin.qq.com "${school}"`
  const url = `https://m.baidu.com/s?word=${encodeURIComponent(word)}` + (page ? `&pn=${page * 10}` : '')
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    },
    signal: AbortSignal.timeout(30000),
    redirect: 'follow'
  })
  const html = await res.text()
  const blocked =
    /wappass\.baidu\.com|\/captcha\/|tuxing/i.test(res.url || '') ||
    (html.length < 8000 && /百度安全验证|请输入验证码/.test(html))
  const links = [
    ...new Set([...html.matchAll(/https?:\/\/mp\.weixin\.qq\.com\/s\?[^"' <>\\]*/g)].map((m) => cleanUrl(m[0])))
  ]
  const out = { school, page, blocked, bytes: html.length, at: new Date().toISOString(), links }
  if (!blocked) fs.writeFileSync(file, JSON.stringify(out))
  return out
}

/** 打开一篇文章，读出公众号名 + 合集 id。被拦时返回 blocked */
async function inspectArticle(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://mp.weixin.qq.com/' },
    signal: AbortSignal.timeout(30000),
    redirect: 'follow'
  })
  const html = await res.text()
  const nick =
    (html.match(/id="js_name"[^>]*>([^<]{1,40})</) || [])[1] ||
    (html.match(/var\s+nickname\s*=\s*"([^"]*)"/) || [])[1] ||
    (html.match(/"nick_name"\s*:\s*"([^"]*)"/) || [])[1] ||
    ''
  const albumIds = [...new Set([...html.matchAll(/album_id["'\s:=]{0,6}(\d{10,25})/g)].map((m) => m[1]))]
  // 字节数小且读不出号名，才判定被拦；有些页面小但号名读得出来，那也算数
  const blocked = html.length < BLOCK_MIN_BYTES && !nick.trim()
  return { blocked, bytes: html.length, nickname: nick.trim(), albumIds }
}

/* ---------------- 结果存取 ---------------- */

function loadResults() {
  try {
    const r = JSON.parse(fs.readFileSync(RESULTS, 'utf8'))
    if (r && typeof r === 'object' && r.schools) return r
  } catch {
    /* 第一次跑，或文件坏了 */
  }
  return { machine: os.hostname(), startedAt: new Date().toISOString(), schools: {} }
}

function saveResults(r) {
  r.updatedAt = new Date().toISOString()
  fs.writeFileSync(RESULTS, JSON.stringify(r, null, 2))
}

function readSchools() {
  if (!fs.existsSync(SCHOOLS_FILE)) return []
  return fs
    .readFileSync(SCHOOLS_FILE, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter(Boolean)
}

/* ---------------- 主流程 ---------------- */

async function main() {
  const schools = readSchools()
  console.log('='.repeat(56))
  console.log('  找号工具    本机：' + os.hostname())
  console.log('='.repeat(56))
  if (!schools.length) {
    console.log('\n  schools.txt 是空的。把分给你的学校名填进去，一行一个，再双击一次。\n')
    return
  }
  const results = loadResults()
  const todo = schools.filter((s) => FORCE || results.schools[s]?.status !== 'ok')
  console.log(`  待查 ${schools.length} 所，其中已完成的 ${schools.length - todo.length} 所会自动跳过`)
  console.log(`  本次要查：${todo.length ? todo.join('、') : '（都查过了）'}\n`)
  if (!todo.length) {
    console.log('  没有要查的了。想重查加 --force。\n')
    exportFiles(results)
    return
  }

  let stopped = ''
  for (let n = 0; n < todo.length && !stopped; n += 1) {
    const school = todo[n]
    console.log(`[${n + 1}/${todo.length}] ${school}`)
    const entry = { school, status: 'none', candidates: [], note: '', at: new Date().toISOString() }
    results.schools[school] = entry

    const links = []
    for (let p = 0; p < PAGES; p += 1) {
      let page
      try {
        page = await baiduPage(school, p)
      } catch (e) {
        entry.note = '百度请求失败：' + (e && e.message ? e.message : String(e))
        console.log('    百度请求失败，跳过这个学校（网络问题，不算被拦）')
        break
      }
      if (page.blocked) {
        stopped = '百度的验证码'
        entry.status = 'blocked'
        entry.note = '百度返回验证页'
        console.log('    百度被拦了（验证页）')
        break
      }
      console.log(`    百度第 ${p + 1} 页：${page.links.length} 条链接`)
      links.push(...page.links)
      if (p < PAGES - 1) await sleep(3500 + Math.random() * 2500)
    }
    if (stopped) break

    const uniq = [...new Set(links)]
    const count = new Map()
    for (const u of uniq) {
      const b = bizOf(u)
      if (b) count.set(b, (count.get(b) || 0) + 1)
    }
    if (!count.size) {
      entry.status = 'none'
      entry.note = '百度没收录这个学校的公众号文章'
      console.log('    没拿到任何公众号链接')
      saveResults(results)
      await sleep(1500)
      continue
    }

    // 出现次数多的更可能是主号；出现一次的多半是转发/引用的别家号
    const ranked = [...count].sort((a, b) => b[1] - a[1]).slice(0, 3)
    for (const [biz, times] of ranked) {
      const sample = uniq.find((u) => bizOf(u) === biz)
      let info
      try {
        info = await inspectArticle(sample)
      } catch (e) {
        info = { blocked: true, bytes: 0, nickname: '', albumIds: [] }
      }
      if (info.blocked) {
        stopped = '微信文章页的验证页'
        entry.status = 'blocked'
        entry.note = `文章页只回了 ${info.bytes} 字节（正常 3MB 以上），是被拦了`
        console.log(`    打开文章页被拦（${info.bytes} 字节）`)
        break
      }
      const core = coreOf(school)
      const aliases = aliasesOf(school)
      const belongs =
        !!info.nickname &&
        (info.nickname.includes(school) ||
          (!!core && info.nickname.includes(core)) ||
          aliases.some((a) => info.nickname.includes(a)))
      const kind = kindOf(info.nickname, school)
      entry.candidates.push({
        biz,
        times,
        nickname: info.nickname,
        belongs,
        kind,
        albums: info.albumIds.length,
        albumIds: info.albumIds,
        sample
      })
      console.log(
        `    「${info.nickname || '(读不出号名)'}」 ${times} 次  ` +
          `${belongs ? (kind === 'main' ? '✓ 就是本校' : kind === 'sub' ? '✓ 本校子号' : '✓ 像本校') : '✗ 不像'}` +
          `  合集 ${info.albumIds.length} 本`
      )
      if (belongs) entry.status = 'ok'
      /*
       * 号名和校名一模一样，就可以收工了。
       * 每多开一个文章页就多烧一次 IP 额度，而一台上限只有七八次 ——
       * 为了确认已经确认过的事，把后面几所学校的机会也烧掉，不划算。
       */
      if (info.nickname === school) break
      if (belongs && info.albumIds.length > 0) break
      await sleep(2500 + Math.random() * 1500)
    }
    saveResults(results)
    if (!stopped) await sleep(1500)
  }

  saveResults(results)
  exportFiles(results)

  const ok = Object.values(results.schools).filter((s) => s.status === 'ok').length
  const blocked = Object.values(results.schools).filter((s) => s.status === 'blocked').length
  console.log('\n' + '-'.repeat(56))
  console.log(`  已认出 ${ok} 所，被拦 ${blocked} 所`)
  if (stopped) {
    console.log(`\n  被拦了：${stopped}。这一台电脑今天的额度用完，先停下是正确的。`)
    console.log('  换个网络（比如手机热点）再双击一次，工具会自动从没查完的学校接着跑。')
  }
  console.log('\n  结果文件已经放到桌面：「找号结果-' + os.hostname() + '.txt」')
  console.log('  把这个文件发回去就行。\n')
}

/** 导出两份：txt 给人看，json 给我合并 */
function exportFiles(results) {
  const desk = fs.existsSync(path.join(os.homedir(), 'Desktop'))
    ? path.join(os.homedir(), 'Desktop')
    : HERE
  const base = `找号结果-${os.hostname()}`
  const list = Object.values(results.schools)
  const okList = list.filter((s) => s.status === 'ok')

  const lines = []
  lines.push(`找号结果    ${new Date().toLocaleString('zh-CN')}`)
  lines.push(`电脑：${results.machine}`)
  lines.push(`共查 ${list.length} 所，认出 ${okList.length} 所`)
  lines.push('')
  for (const s of list) {
    const tag = s.status === 'ok' ? '✓ 找到' : s.status === 'blocked' ? '× 被拦' : '— 没找到'
    lines.push(`【${s.school}】${tag}${s.note ? '　' + s.note : ''}`)
    for (const c of s.candidates || []) {
      // 不像本校的一律算「无关」，否则「内蒙古招生考试」会顶着「子号」的帽子误导人
      const mark = !c.belongs ? '  ' : c.kind === 'main' ? '★ ' : c.kind === 'sub' ? '☆ ' : '· '
      const kindText = !c.belongs
        ? '无关'
        : c.kind === 'main'
          ? '主号'
          : c.kind === 'sub'
            ? '子号'
            : '相关号'
      lines.push(`  ${mark}「${c.nickname || '(读不出号名)'}」　${kindText}　合集 ${c.albums} 本`)
      lines.push(`        ${c.sample}`)
    }
    lines.push('')
  }
  lines.push('说明：★ 号名与校名完全一致，通常就是本校主号；☆ 是招生/就业/校友会这类子号；')
  lines.push('      · 是名字里带校名但不是主号的。合集 0 本也照样发回来，')
  lines.push('      能看出这个号有没有内容可挖 —— 合集是唯一不用登录就能大批量取文章的通道。')

  fs.writeFileSync(path.join(desk, base + '.txt'), lines.join('\r\n'), 'utf8')
  fs.writeFileSync(path.join(desk, base + '.json'), JSON.stringify(results, null, 2), 'utf8')
}

if (require.main === module) {
  main().catch((e) => {
  console.error('\n出错了：', e && e.message ? e.message : e)
  console.error('把这个截图发回去就行，不用重试。')
    process.exitCode = 1
  })
}

module.exports = { coreOf, kindOf }
