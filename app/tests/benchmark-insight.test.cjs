'use strict'

/**
 * 灵感库的三件事：怎么把文章聚成一场活动、怎么打分、怎么按想法找。
 *
 * 这三件只要有一件判错，界面给出的结论就是错的——比如把两场不同的活动
 * 并成一场，那场「活动」的推文数会凭空翻倍，反响分也就虚高，
 * 用户照着学的时候会以为人家发了四篇稿子，其实只有两篇。
 */

const test = require('node:test')
const assert = require('node:assert')
const {
  clusterArticles,
  scoreActivity,
  ideaMatch,
  longestCommonRun,
  isDigest,
  coreTitle
} = require('../.test-out/main/services/benchmark/insight.js')

const art = (id, title, publishedAt, extra = {}) => ({
  id,
  school: 'A大',
  sourceName: 'A大学生会',
  title,
  publishedAt,
  startAt: null,
  ...extra
})

// ---------- 聚簇 ----------

test('预告和回顾会并成同一场活动', () => {
  const items = [
    art(1, '2026年迎新晚会节目招募来啦！', '2026-09-01 10:00'),
    art(2, '迎新晚会圆满落幕', '2026-09-20 10:00')
  ]
  const c = clusterArticles(items)
  assert.equal(c.get(1).key, c.get(2).key)
  assert.equal(c.get(1).size, 2)
  assert.equal(c.get(1).hasReview, true, '第二篇是收尾稿')
})

test('同一个大帽子下的两场不同活动不会被并', () => {
  // 这两条标题共享「化工学院 + 寒假社会实践」，但一场是宣讲会、一场是答辩，
  // 举办时间差两个月——判定必须靠时间把它们拆开
  const items = [
    art(1, '化工学院2025年寒假社会实践宣讲会', '2026-03-01 10:00', { startAt: '2026-03-05 14:00' }),
    art(2, '化工学院2025年寒假社会实践立项答辩', '2026-05-01 10:00', { startAt: '2026-05-06 14:00' })
  ]
  const c = clusterArticles(items)
  assert.notEqual(c.get(1).key, c.get(2).key)
  assert.equal(c.get(1).size, 1)
})

test('跨年的迎新晚会是两场', () => {
  const items = [
    art(1, '2024年迎新晚会', '2024-12-31 20:00'),
    art(2, '2025年迎新晚会', '2025-01-05 20:00')
  ]
  const c = clusterArticles(items)
  assert.notEqual(c.get(1).key, c.get(2).key, '年份不同不能并')
})

test('「一周活动预告」这类周刊不参与聚簇', () => {
  assert.equal(isDigest('上科大一周活动预告（10.13-10.19）'), true)
  assert.equal(isDigest('迎新晚会节目招募'), false)
  const items = [
    art(1, '上科大一周活动预告（10.13-10.19）', '2026-10-13 09:00'),
    art(2, '上科大一周活动预告（10.20-10.26）', '2026-10-20 09:00')
  ]
  const c = clusterArticles(items)
  assert.equal(c.get(1).size, 1)
  assert.equal(c.get(2).size, 1)
})

test('「栏目 | 院系」不会被并成一场（竖线两边要按长短取舍）', () => {
  const items = [
    art(1, '学在复旦 | 外国语言文学系', '2026-03-01 10:00'),
    art(2, '学在复旦 | 历史学系', '2026-03-02 10:00')
  ]
  const c = clusterArticles(items)
  assert.notEqual(c.get(1).key, c.get(2).key)
  // 留下来的应该是长的那边（院系名），而不是短栏目
  assert.equal(coreTitle('学在复旦 | 外国语言文学系'), '外国语言文学系')
})

test('最长公共片段能识别「同一个帽子、不同的事」', () => {
  const a = '化工学院寒假社会实践宣讲会'
  const b = '化工学院寒假社会实践立项答辩'
  assert.ok(longestCommonRun(a, b) >= 8, '共享片段确实很长')
})

// ---------- 评分 ----------

const activity = (over = {}) => ({
  kind: '晚会',
  startAt: '2026-09-20 19:00',
  location: '相辉堂',
  audience: '全校',
  orgForm: '线下',
  joinMethod: '抢票',
  coOrganizer: '',
  duration: '一晚',
  scale: '',
  promoChannels: [],
  agenda: [],
  highlights: ['原创节目'],
  migrationFit: 'easy',
  migrationNote: '',
  confidence: 0.9,
  ...over
})

const score = (over = {}) =>
  scoreActivity({
    title: '2026年迎新晚会',
    body: '正文'.repeat(400),
    publishedAt: '2026-09-21 10:00',
    school: 'A大',
    cluster: { size: 1, publishers: 1, hasReview: false },
    activity: activity(),
    ...over
  })

test('多篇 + 收尾稿 + 规模，反响分明显更高', () => {
  const solo = score()
  const rich = score({
    cluster: { size: 3, publishers: 2, hasReview: true },
    activity: activity({ scale: '预计 800 人参加' })
  })
  assert.equal(solo.buzz, 30, '单篇且无规模：22 起分 + 单篇 8')
  assert.ok(rich.buzz > 70, `应有 70+，实际 ${rich.buzz}`)
  assert.ok(rich.total > solo.total)
})

test('信息缺项会把「信息完整」压下去，并在依据里说明缺什么', () => {
  const full = score()
  const thin = score({
    activity: activity({ startAt: null, location: '', joinMethod: '', highlights: [] })
  })
  assert.ok(full.quality > thin.quality)
  const part = thin.parts.find((p) => p.key === 'quality')
  assert.match(part.why, /缺/)
})

test('不可迁移的活动拿不到高分', () => {
  const easy = score()
  const never = score({ activity: activity({ migrationFit: 'unsuitable' }) })
  assert.ok(easy.fit > never.fit)
  assert.ok(never.fit <= 30)
})

test('每项分数都带一句能核对的依据', () => {
  const s = score({ cluster: { size: 2, publishers: 1, hasReview: true } })
  assert.equal(s.parts.length, 3)
  for (const p of s.parts) {
    assert.ok(p.label.length > 0)
    assert.ok(p.why.length > 0, `${p.key} 缺依据`)
  }
  assert.ok(s.note.length > 4, '卡片上要有一句结论')
})

// ---------- 按想法检索 ----------

const doc = (title, kind = '', highlights = []) => ({
  title,
  kind,
  highlights,
  body: ''
})

test('「知识竞赛」能命中标题里写着竞赛的文章', () => {
  const m = ideaMatch('知识竞赛', doc('知识竞赛圆满落幕', '竞赛'))
  assert.ok(m.score >= 50, `应 ≥50，实际 ${m.score}`)
  assert.ok(m.hits.includes('知识竞赛'))
})

test('「我想办个音乐节」去掉口语前缀后仍能命中', () => {
  const m = ideaMatch('我想办个音乐节', doc('草坪音乐会', '音乐会'))
  assert.ok(m.score > 0, '口语前缀不能把整句带偏')
})

test('「能吸引新生的活动」靠主题词找到迎新类', () => {
  const m = ideaMatch('能吸引新生的活动', doc('2026级新生开学典礼'))
  assert.ok(m.score > 0)
  assert.ok(m.hits.includes('新生'))
})

test('毫不相干的内容不给分', () => {
  const m = ideaMatch('知识竞赛', doc('关于调整宿舍熄灯时间的通知'))
  assert.equal(m.score, 0)
  assert.equal(m.hits.length, 0)
})

test('正文里随口提一句不算相关', () => {
  const m = ideaMatch('知识竞赛', {
    title: '毕业季|写给四年后的自己',
    kind: '',
    highlights: [],
    body: '去年我们办过知识竞赛，今年想换个形式'
  })
  assert.ok(m.score < 40, '只靠正文蹭到不能给高分')
})
