'use strict'
/**
 * 合集采集通道的回归测试。
 *
 * 这一段解决的是「公众号还能不能联网抓到新文章」的问题。2026-11 之后三条老路
 * （百度 site:、搜狗微信、公众号历史页）全部不通，只剩 appmsgalbum 还开着，
 * 所以这里的解析规则一旦被改坏，界面不会报错——它只会安静地返回「没挖到合集」，
 * 看起来像「这些号本来就没有合集」。这类静默失败最难查，必须钉死。
 *
 * 先编译：node node_modules/typescript/bin/tsc -p tsconfig.test.json
 * 再运行：node --test tests/benchmark-album.test.cjs
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')

const { openDatabase } = require('../.test-out/main/db/database.js')
const { extractAlbumRefs } = require('../.test-out/main/services/benchmark/album.js')
const { albumScanTargets, markAlbumScanned, knownAlbumKeys, saveAlbum, listAlbums } = require(
  '../.test-out/main/db/dao/benchmarkDao.js'
)

/** 真实的文章页里有两种写法：头部合集标签用单引号，尾部卡片用 JSON 字段名 */
const HEADER_SNIPPET = `
  <script>
    var biz = "MzUyMjc1Mjc4Nw==";
    var album_id = "2539661038154285059";
  </script>
  <div class="album-tag">迎新特辑</div>
`

const CARD_SNIPPET = `
  <div data-album_id="4136883817799696384">一二·九</div>
  <div data-album_id="4136883817799696384">重复出现一次</div>
`

test('extractAlbumRefs：从文章页里挖出 biz 和合集 id', () => {
  const r = extractAlbumRefs(HEADER_SNIPPET)
  assert.equal(r.biz, 'MzUyMjc1Mjc4Nw==')
  assert.deepEqual(r.albumIds, ['2539661038154285059'])
})

test('extractAlbumRefs：同一本书出现两次只算一本', () => {
  const r = extractAlbumRefs(CARD_SNIPPET)
  assert.deepEqual(r.albumIds, ['4136883817799696384'])
})

test('extractAlbumRefs：没有合集时返回空数组，而不是抛异常', () => {
  const r = extractAlbumRefs('<html><body><p>普通推文，没挂合集</p></body></html>')
  assert.equal(r.biz, '')
  assert.deepEqual(r.albumIds, [])
})

test('extractAlbumRefs：biz 也能从查询串里取（有的页面不写 var biz）', () => {
  const r = extractAlbumRefs('<a href="https://mp.weixin.qq.com/s?__biz=MzAwNjA1ODE4Mw==&mid=1&idx=1">x</a>')
  assert.equal(r.biz, 'MzAwNjA1ODE4Mw==')
})

test('v33 迁移：合集表与扫描时间列都在，且重复迁移不炸', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-album-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const db = openDatabase(join(dir, 'album.db'))
  const cols = db.prepare("PRAGMA table_info('bench_album')").all().map((c) => c.name)
  for (const name of ['biz', 'album_id', 'title', 'school', 'article_total', 'last_synced_at']) {
    assert.ok(cols.includes(name), `bench_album 缺列 ${name}`)
  }
  const sourceCols = db.prepare("PRAGMA table_info('bench_source')").all().map((c) => c.name)
  assert.ok(sourceCols.includes('album_scan_at'), 'bench_source 缺 album_scan_at')

  // 同一本合集写两次：第二次是更新，不是插一条新的
  const input = { biz: 'biz1', albumId: '100', title: '迎新', sourceId: null, school: '复旦大学', articleTotal: 10 }
  saveAlbum(db, input)
  saveAlbum(db, { ...input, title: '迎新特辑', articleTotal: 12 })
  const rows = listAlbums(db)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, '迎新特辑')
  assert.equal(rows[0].articleTotal, 12)
  assert.ok(knownAlbumKeys(db).has('biz1:100'))
  db.close()
})

test('albumScanTargets：探过的源在冷却期内不再出现', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-album-scan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openDatabase(join(dir, 'scan.db'))

  db.prepare("INSERT INTO bench_source (name, school, category, enabled) VALUES ('复旦大学学生会', '复旦大学', 'student', 1)").run()
  const sourceId = db.prepare('SELECT id FROM bench_source').get().id
  db.prepare(
    "INSERT INTO bench_article (source_id, url_key, url, title, status) VALUES (?, 'k1', ?, '一篇文章', 'parsed')"
  ).run(sourceId, 'https://mp.weixin.qq.com/s?__biz=AAA&mid=1&idx=1&sn=abc')

  assert.equal(albumScanTargets(db, { days: 7 }).length, 1)

  markAlbumScanned(db, sourceId)
  // 刚探过 → 7 天冷却里不该再被挑中
  assert.equal(albumScanTargets(db, { days: 7 }).length, 0)
  // 冷却设 0 天 → 又回到队列里（这就是「过几天再来」的实现方式）
  assert.equal(albumScanTargets(db, { days: 0 }).length, 1)

  db.close()
})
