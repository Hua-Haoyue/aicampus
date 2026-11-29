'use strict'
/**
 * 同类名次与同类对标。
 *
 * 要守住的两条：
 * 1. 不同类别的活动不能混在一起排名。一场 3000 人的迎新晚会天然比一场
 *    二十人的读书会「反响高」，混排会让读书会永远垫底，而它在自己那类里
 *    可能办得最好。
 * 2. 「同类里做得更好的」必须真的是**另一场**活动、**另一所学校**。
 *    同一场活动的预告稿排在回顾稿前面，那不是对标，是自己跟自己比。
 */

const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')

const { benchmarkMigrations } = require('../.test-out/main/db/benchmarkSchema.js')
const { listInsights } = require('../.test-out/main/services/benchmark/insightService.js')

let passed = 0
let failed = 0

function run(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error.message}`)
  }
}

function makeDb() {
  const db = new DatabaseSync(':memory:')
  for (const m of benchmarkMigrations) for (const sql of m.up) db.exec(sql)
  return db
}

let seq = 0
/**
 * 造一条「已抽取、已评分」的活动。
 *
 * body 必须超过 40 字：loadRows 会把太短的当抓取失败剔掉，
 * 测试里忘了这一点，会得到一张空表却以为是查询写错了。
 */
function add(db, opts) {
  seq += 1
  const id = seq
  const {
    school = 'A大学',
    name = `${school}学生会${id}`,
    title,
    kind = '',
    total,
    buzz = 0,
    quality = 0,
    fit = 0,
    note = '',
    publishedAt = '2026-03-01 10:00:00',
    clusterId = null,
    clusterSize = 1,
    enabled = 1
  } = opts
  db.prepare('insert into bench_source (id, name, school, enabled) values (?,?,?,?)').run(
    id,
    name,
    school,
    enabled
  )
  db.prepare(
    `insert into bench_article (id, source_id, url_key, url, title, published_at, status, body)
     values (?,?,?,?,?,?,'ok',?)`
  ).run(
    id,
    id,
    `key-${id}`,
    `https://mp.weixin.qq.com/s?__biz=BBB&mid=${id}&idx=1`,
    title,
    publishedAt,
    `这是关于${title}的正文，写了一些现场情况和参加的人。`.repeat(3)
  )
  db.prepare('insert into bench_activity (article_id, kind, start_at) values (?,?,?)').run(
    id,
    kind,
    publishedAt
  )
  db.prepare(
    `update bench_activity
        set score_total=?, score_buzz=?, score_quality=?, score_fit=?,
            score_pct=0, score_note=?, score_detail='[]',
            cluster_id=?, cluster_size=?
      where article_id=?`
  ).run(total, buzz, quality, fit, note, clusterId ?? String(id), clusterSize, id)
  return id
}

function seed() {
  const db = makeDb()
  // 三场竞赛，分数从高到低
  const c1 = add(db, { school: 'A大学', title: '数学建模竞赛', total: 82, buzz: 70, note: '连续 3 篇、有收尾稿' })
  const c2 = add(db, { school: 'B大学', title: '程序设计大赛', total: 74, buzz: 62, note: '连续 2 篇' })
  const c3 = add(db, { school: 'C大学', title: '电子设计竞赛', total: 58, buzz: 50, note: '只有一篇' })
  // 三场演出，整体分数低一档——混排的话它们会被竞赛全部压在下面
  const p1 = add(db, { school: 'A大学', title: '校园音乐节', total: 66, buzz: 55 })
  const p2 = add(db, { school: 'B大学', title: '话剧社年度演出', total: 61, buzz: 52 })
  const p3 = add(db, { school: 'C大学', title: '元旦文艺汇演', total: 47, buzz: 44 })
  // 认不出类型的两条，进「其他」
  const o1 = add(db, { school: 'A大学', title: '食堂新菜品鉴', total: 90, buzz: 88 })
  const o2 = add(db, { school: 'B大学', title: '图书馆闭馆安排', total: 30, buzz: 20 })
  return { db, c1, c2, c3, p1, p2, p3, o1, o2 }
}

run('同类型内单独排名，竞赛和演出互不影响', () => {
  const { db, c1, c2, c3, p1 } = seed()
  const page = listInsights(db, { limit: 50 })
  const by = new Map(page.items.map((i) => [i.articleId, i]))

  assert.equal(by.get(c1).bucket, '比赛与竞赛')
  assert.equal(by.get(c1).kindRank, 1)
  assert.equal(by.get(c1).kindTotal, 3)
  assert.equal(by.get(c3).kindRank, 3)
  // 演出里分数最高的那条也是「同类第 1」，尽管它全库排在竞赛三条后面
  assert.equal(by.get(p1).bucket, '晚会与演出')
  assert.equal(by.get(p1).kindRank, 1)
  assert.equal(by.get(p1).kindTotal, 3)
  assert.ok(by.get(p1).rank > by.get(c2).rank, '全库名次上它排在竞赛第二名之后')
  assert.ok(by.get(p1).rank < by.get(c3).rank, '但仍高于竞赛最后一名——混排就会得出「演出不如竞赛」的假结论')
})

run('「其他」是个杂物筐，不参与同类排名', () => {
  const { db, o1 } = seed()
  const page = listInsights(db, { limit: 50 })
  const row = page.items.find((i) => i.articleId === o1)
  assert.equal(row.bucket, '其他')
  assert.equal(row.kindRank, 0, '杂物筐里的名次没有意义')
  assert.equal(row.kindTotal, 0)
  assert.equal(row.peers.length, 0)
})

run('同类里做得更好的：只给别的学校、且分数确实更高', () => {
  const { db, c3, c1, c2 } = seed()
  const page = listInsights(db, { limit: 50 })
  const row = page.items.find((i) => i.articleId === c3)
  assert.equal(row.peers.length, 2)
  assert.deepEqual(
    row.peers.map((p) => p.articleId),
    [c1, c2],
    '按分数从高到低'
  )
  assert.ok(
    row.peers.every((p) => p.total > row.total),
    '对方分数必须真的更高'
  )
  assert.ok(
    row.peers.every((p) => p.school !== row.school),
    '不能把本校的活动当成「别人怎么做的」'
  )
  assert.equal(page.items.find((i) => i.articleId === c1).peers.length, 0, '第一名的上面没人')
})

run('同一场活动的另一篇稿子不算对标', () => {
  const db = makeDb()
  // 同属一场活动的两篇：预告 70 分、回顾 85 分，cluster 相同
  const prev = add(db, {
    school: 'A大学',
    title: '数学建模竞赛报名',
    total: 70,
    clusterId: 'x1',
    clusterSize: 2
  })
  const review = add(db, {
    school: 'A大学',
    title: '数学建模竞赛获奖名单',
    total: 85,
    clusterId: 'x1',
    clusterSize: 2
  })
  add(db, { school: 'B大学', title: '程序设计大赛', total: 88 })
  const page = listInsights(db, { limit: 50 })
  const row = page.items.find((i) => i.articleId === prev)
  assert.ok(
    !row.peers.some((p) => p.articleId === review),
    '自己那篇回顾稿不该出现在「别人做得更好」里'
  )
  assert.equal(row.peers.length, 1, '只剩外校那条')
})

run('每所学校在「做得更好的」里只出现一次', () => {
  const db = makeDb()
  add(db, { school: 'B大学', title: '数学建模竞赛', total: 90 })
  add(db, { school: 'B大学', title: '程序设计大赛', total: 88 })
  add(db, { school: 'B大学', title: '电子设计竞赛', total: 86 })
  add(db, { school: 'C大学', title: '智能车竞赛', total: 80 })
  const low = add(db, { school: 'A大学', title: '机器人竞赛', total: 50 })
  const page = listInsights(db, { limit: 50 })
  const row = page.items.find((i) => i.articleId === low)
  assert.equal(row.peers.length, 2, 'B 大学三条只取一条，加上 C 大学')
  assert.deepEqual(
    row.peers.map((p) => p.school),
    ['B大学', 'C大学']
  )
})

run('按类型筛选：只回这一类', () => {
  const { db } = seed()
  const page = listInsights(db, { bucket: '晚会与演出', limit: 50 })
  assert.equal(page.items.length, 3)
  assert.ok(page.items.every((i) => i.bucket === '晚会与演出'))
})

run('类型清单按场数给，不受当前筛选影响', () => {
  const { db } = seed()
  const page = listInsights(db, { scope: 'home', limit: 50 })
  const count = (label) => page.buckets.find((b) => b.label === label)?.count ?? 0
  assert.equal(count('比赛与竞赛'), 3, '只看本校时，类型清单仍要给出全库的数')
  assert.equal(count('晚会与演出'), 3)
})

run('名次并列时按反响分再排，且顺序稳定', () => {
  const db = makeDb()
  const a = add(db, { school: 'A大学', title: '数学建模竞赛', total: 70, buzz: 50 })
  const b = add(db, { school: 'B大学', title: '程序设计大赛', total: 70, buzz: 65 })
  const page = listInsights(db, { limit: 50 })
  const by = new Map(page.items.map((i) => [i.articleId, i]))
  assert.equal(by.get(b).kindRank, 1, '同分看反响，反响高的在前')
  assert.equal(by.get(a).kindRank, 2)
})

run('停用的源不再进榜单', () => {
  const db = makeDb()
  add(db, { school: 'A大学', title: '数学建模竞赛', total: 80 })
  add(db, { school: 'B大学', title: '程序设计大赛', total: 70, enabled: 0 })
  const page = listInsights(db, { limit: 50 })
  assert.equal(page.items.length, 1, '停用的号停用之后就该从榜单上消失')
  assert.equal(page.scored, 2, '已经算过的分还在库里，只是不再展示')
})

run('学校立不起来的源会被单独点出来', () => {
  const db = makeDb()
  // 考研机构号：名字里没有校名，抽出来的活动也没法归属到任何学校
  add(db, {
    school: '',
    name: '文都比邻考研心理',
    title: '心理学考研复试解读',
    total: 90
  })
  add(db, { school: 'A大学', title: '数学建模竞赛', total: 60 })
  const page = listInsights(db, { limit: 50 })
  assert.equal(page.unnamedSources.length, 1)
  assert.equal(page.unnamedSources[0].name, '文都比邻考研心理')
  assert.equal(page.unnamedSources[0].count, 1)
  // 没有学校的活动不参与「同类里做得更好的」，否则会推出一条「学校未识别」
  const named = page.items.find((i) => i.school === 'A大学')
  assert.equal(named.peers.length, 0, '库里唯一比它高分的没有学校，不能拿来对标')
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
