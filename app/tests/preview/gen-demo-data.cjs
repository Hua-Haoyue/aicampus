/**
 * 从 resources/demo.db 生成一份渲染层预览用的数据。
 *
 * 目的：空界面看不出真问题——长标题会不会挤断、列表会不会溢出、统计数字对不对。
 * 这里只做字段搬运（snake_case → camelCase），不复制业务逻辑。
 *
 * 输出：.tmp/preview/demo-data.json
 */
const { DatabaseSync } = require('node:sqlite')
const fs = require('node:fs')
const path = require('node:path')

const APP = path.resolve(__dirname, '../..')
const db = new DatabaseSync(path.join(APP, 'resources/demo.db'), { readOnly: true })

const schools = db.prepare('select * from bench_school order by sort_order, id').all()
const sources = db.prepare('select * from bench_source order by id').all()
const articles = db.prepare('select * from bench_article order by published_at desc').all()
const activities = db.prepare('select * from bench_activity').all()

const actByArticle = new Map(activities.map((a) => [a.article_id, a]))
const srcById = new Map(sources.map((s) => [s.id, s]))

const homeSchool = schools.find((s) => s.is_home)

const articleRows = articles.map((a) => {
  const src = a.source_id != null ? srcById.get(a.source_id) : null
  const act = actByArticle.get(a.id)
  return {
    id: a.id,
    sourceId: a.source_id,
    school: src?.school || a.hint_school || '',
    sourceName: src?.name || '',
    title: a.title,
    url: a.url,
    publishedAt: a.published_at,
    status: a.status,
    isActivity: a.is_activity === null ? null : Boolean(a.is_activity),
    kind: act?.kind || '',
    weekNo: act?.week_no ?? null,
    isSecondNotice: Boolean(act?.is_second_notice),
    noticeKind: act?.notice_kind || '',
    migrationFit: act?.migration_fit || '',
    isHome: (src?.school || '') === (homeSchool?.name || ''),
    fetchedAt: a.fetched_at,
    error: a.error || ''
  }
})

const countBy = (rows, key) => {
  const m = new Map()
  for (const r of rows) m.set(r[key], (m.get(r[key]) || 0) + 1)
  return m
}

const artBySchool = countBy(articleRows, 'school')
const actBySchool = countBy(articleRows.filter((r) => r.isActivity), 'school')
const srcBySchool = countBy(sources, 'school')

const schoolList = schools.map((s) => ({
  id: s.id,
  name: s.name,
  shortName: s.short_name || s.name,
  isHome: Boolean(s.is_home),
  enabled: Boolean(s.enabled),
  articleCount: artBySchool.get(s.name) || 0,
  activityCount: actBySchool.get(s.name) || 0,
  sourceCount: srcBySchool.get(s.name) || 0,
  candidates: [],
  knownAccounts: (() => {
    try {
      return JSON.parse(s.known_accounts || '[]')
    } catch {
      return []
    }
  })()
}))

const stats = {
  sources: sources.length,
  articles: articleRows.length,
  activities: articleRows.filter((r) => r.isActivity).length,
  deleted: articleRows.filter((r) => r.status === 'deleted').length,
  pending: articleRows.filter((r) => r.status === 'new').length,
  unparsed: articleRows.filter((r) => r.status === 'fetched').length,
  unreachable: articleRows.filter((r) => r.status === 'unreachable').length
}

const kinds = [...new Set(activities.map((a) => a.kind).filter(Boolean))]

const data = {
  benchSchoolList: schoolList,
  benchStats: stats,
  benchArticles: articleRows,
  benchSources: sources.map((s) => ({
    id: s.id,
    ghId: s.gh_id || '',
    name: s.name,
    school: s.school,
    category: s.category,
    enabled: Boolean(s.enabled),
    articleCount: articleRows.filter((r) => r.sourceName === s.name).length,
    lastArticleAt: articleRows.find((r) => r.sourceName === s.name)?.publishedAt ?? null
  })),
  benchKinds: kinds,
  benchAudit: { suspicious: [], articleCount: 0, offTopic: [] }
}

const outDir = path.join(APP, '../.tmp/preview')
fs.mkdirSync(outDir, { recursive: true })
const out = path.join(outDir, 'demo-data.json')
fs.writeFileSync(out, JSON.stringify(data))
console.log('写入', out, (fs.statSync(out).size / 1024).toFixed(0) + 'KB')
console.log('学校', schoolList.length, '源', sources.length, '文章', articleRows.length, '活动', stats.activities, '类型', kinds.length)
