'use strict'
/**
 * 「采集即发现」的回归测试。
 *
 * 这一版把两件事合到了一起：采正文的时候顺手从同一个页面里抠出合集，
 * 采完当场把新合集展开。它带来一条很容易被改坏的隐形规则——
 * 登记合集不能把「已经展开过」的那本重新写成待展开，否则每采一篇就重拉一整本，
 * 一千篇下来会白跑上千次请求，而界面上看不出任何异常，只是变慢。
 *
 * 那条规则没有类型能兜住，只能靠这里钉死。
 *
 * 先编译：node node_modules/typescript/bin/tsc -p tsconfig.test.json
 * 再运行：node --test tests/benchmark-album-harvest.test.cjs
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')

const { openDatabase } = require('../.test-out/main/db/database.js')
const { extractAlbumRefsFromHtml } = require('../.test-out/main/services/benchmark/page.js')
const { bizFromUrl } = require('../.test-out/main/services/benchmark/album.js')
const {
  noteAlbumRef,
  pendingAlbums,
  markAlbumExpanded,
  albumStats,
  saveAlbum,
  listAlbums,
  purgeSources,
  upsertSource
} = require('../.test-out/main/db/dao/benchmarkDao.js')

/**
 * 真实页面里的写法：href 上的 & 被转成 &amp;，__biz 里的 = 被转成 %3D。
 * 这两层编码任意一层没还原，拉回来的就是空合集。
 */
const REAL_LINK = `
  <a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzU0ODc2NTM0OQ%3D%3D&amp;action=getalbum&amp;album_id=3965207890838634504#wechat_redirect">【现场】</a>
`

/** 一篇文章页里挂多本合集是常态：实测某个号一篇里就有 5 本 */
const MULTI_LINK = `
  <a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzAxMDEwMzczMw%3D%3D&amp;action=getalbum&amp;album_id=1396681246146904067">一</a>
  <a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzAxMDEwMzczMw%3D%3D&amp;action=getalbum&amp;album_id=3103874526595104769">二</a>
  <a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=MzAxMDEwMzczMw%3D%3D&amp;action=getalbum&amp;album_id=1374512541812211712">三</a>
`

/** 同一本合集在页面上出现两次（头部标签 + 尾部卡片），只能算一本 */
const DUP_LINK = `
  <a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=QQQ%3D%3D&amp;action=getalbum&amp;album_id=4136883817799696384">标签</a>
  <a href="https://mp.weixin.qq.com/mp/appmsgalbum?__biz=QQQ%3D%3D&amp;action=getalbum&amp;album_id=4136883817799696384">卡片</a>
`

test('extractAlbumRefsFromHtml：解开 %3D%3D 与 &amp; 两层编码', () => {
  const refs = extractAlbumRefsFromHtml(REAL_LINK)
  assert.equal(refs.length, 1)
  assert.equal(refs[0].biz, 'MzU0ODc2NTM0OQ==')
  assert.equal(refs[0].albumId, '3965207890838634504')
})

test('extractAlbumRefsFromHtml：一页多本合集全部收下', () => {
  const refs = extractAlbumRefsFromHtml(MULTI_LINK)
  assert.equal(refs.length, 3)
  assert.deepEqual(
    refs.map((r) => r.albumId),
    ['1396681246146904067', '3103874526595104769', '1374512541812211712']
  )
  // biz 必须跟着每一本走，不能串成同一个
  assert.ok(refs.every((r) => r.biz === 'MzAxMDEwMzczMw=='))
})

test('extractAlbumRefsFromHtml：同一本重复出现只算一本', () => {
  assert.equal(extractAlbumRefsFromHtml(DUP_LINK).length, 1)
})

test('extractAlbumRefsFromHtml：没有合集返回空数组，不抛异常', () => {
  assert.deepEqual(extractAlbumRefsFromHtml('<html><body><p>普通推文</p></body></html>'), [])
  assert.deepEqual(extractAlbumRefsFromHtml(''), [])
})

test('extractAlbumRefsFromHtml：只认 appmsgalbum 链接，不把散落的数字当 album_id', () => {
  // 页面脚本里到处是长数字；没有 appmsgalbum 上下文的一律不算
  const html = '<script>var t="1396681246146904067"; var album_id="2539661038154285059"</script>'
  assert.deepEqual(extractAlbumRefsFromHtml(html), [])
})

test('bizFromUrl：从文章地址里取 biz 并解码', () => {
  assert.equal(bizFromUrl('https://mp.weixin.qq.com/s?__biz=MzU0ODc2NTM0OQ%3D%3D&mid=1&idx=1'), 'MzU0ODc2NTM0OQ==')
  assert.equal(bizFromUrl('https://mp.weixin.qq.com/s?__biz=AAA==&sn=x'), 'AAA==')
  assert.equal(bizFromUrl('https://mp.weixin.qq.com/s?mid=1'), '')
})

test('noteAlbumRef：登记不能把已展开的合集重置回待展开', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-harvest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'harvest.db'))

  // 先正常展开一本，记成 324 篇
  saveAlbum(db, { biz: 'B1', albumId: '900', title: '【现场】', sourceId: 3, school: '复旦大学', articleTotal: 324 })
  assert.equal(albumStats(db).pending, 0, '展开过的合集不该出现在待展开里')

  // 之后采正文又撞见它两次——这是最常发生的事，绝不能把它打回 0
  noteAlbumRef(db, { biz: 'B1', albumId: '900', title: '', sourceId: 3, school: '复旦大学' })
  noteAlbumRef(db, { biz: 'B1', albumId: '900', title: '【现场】', sourceId: null, school: '' })

  const row = listAlbums(db).find((r) => r.albumId === '900')
  assert.equal(row.articleTotal, 324, 'article_total 被登记动作改坏了')
  assert.equal(albumStats(db).pending, 0)

  // 但名字为空时不能把已有的名字抹掉
  assert.equal(row.title, '【现场】')
  db.close()
})

test('noteAlbumRef：新合集记成待展开，并补上名字', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-harvest-new-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'new.db'))

  noteAlbumRef(db, { biz: 'B2', albumId: '901', title: '择校专栏', sourceId: 5, school: '上海交通大学' })
  const pending = pendingAlbums(db, 10)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].albumId, '901')
  assert.equal(pending[0].title, '择校专栏')
  assert.equal(pending[0].school, '上海交通大学')
  db.close()
})

test('pendingAlbums：展开过的和空 biz 的都不再出现', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-harvest-pend-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'pend.db'))

  noteAlbumRef(db, { biz: 'B3', albumId: '902', title: '甲', sourceId: null, school: '' })
  noteAlbumRef(db, { biz: 'B3', albumId: '903', title: '', sourceId: null, school: '' })
  assert.equal(pendingAlbums(db, 10).length, 2)

  markAlbumExpanded(db, 'B3', '902', 45, '甲（真名）')
  const left = pendingAlbums(db, 10)
  assert.equal(left.length, 1)
  assert.equal(left[0].albumId, '903')

  // 展开后要能补上真名：探针阶段只有 id，名字是调接口才知道的。
  // 不写回来的话界面上是一排「无名合集」，分不清哪本是迎新。
  const named = listAlbums(db).find((r) => r.albumId === '902')
  assert.equal(named.title, '甲（真名）')
  assert.equal(named.articleTotal, 45)

  // 传空名字不能把已有的名字抹掉
  markAlbumExpanded(db, 'B3', '902', 45, '')
  assert.equal(listAlbums(db).find((r) => r.albumId === '902').title, '甲（真名）')

  // 拉回来是空的：标 -1，不能再算待展开，否则每轮都重试一次永远清不掉
  markAlbumExpanded(db, 'B3', '903', 0)
  assert.equal(pendingAlbums(db, 10).length, 0)
  assert.equal(albumStats(db).pending, 0)
  db.close()
})

test('albumStats：把「已知几本 / 还差几本 / 一共多少篇」算对', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-harvest-stat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'stat.db'))

  noteAlbumRef(db, { biz: 'B4', albumId: '904', title: '甲', sourceId: null, school: '' })
  noteAlbumRef(db, { biz: 'B4', albumId: '905', title: '乙', sourceId: null, school: '' })
  markAlbumExpanded(db, 'B4', '904', 12)

  const s = albumStats(db)
  assert.equal(s.total, 2)
  assert.equal(s.pending, 1)
  assert.equal(s.articles, 12)
  db.close()
})

test('purgeSources：清源时要连合集一起清，否则展开合集必撞外键', (t) => {
  // 这是实测踩到的：在「数据体检」里清掉一个号之后，bench_album 里还挂着它的行，
  // 下次展开合集时拿着已经不存在的 source_id 去入队，撞 bench_article 的外键，
  // 整本合集几十篇一条都插不进去——界面上只表现为「这个合集怎么老是补不出东西」。
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-purge-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'purge.db'))

  const sid = upsertSource(db, { name: '文都比邻考研心理', school: '复旦大学', category: 'other' })
  saveAlbum(db, { biz: 'B9', albumId: '990', title: '合辑', sourceId: sid, school: '复旦大学', articleTotal: 0 })
  assert.equal(pendingAlbums(db, 10).length, 1)

  purgeSources(db, [sid])
  assert.equal(pendingAlbums(db, 10).length, 0, '源没了，它名下的合集会变成悬空记录')
  db.close()
})
