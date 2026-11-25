'use strict'
/**
 * 「往期链接滚雪球」的回归测试。
 *
 * 这是目前唯一能在不登录、不用第三方服务的前提下把文章量做起来的路：
 * 每篇文末都挂着同号其他文章的链接，顺着爬，几十条的种子能长到几千条。
 *
 * 它有两个一旦改坏就会静默出事的地方，类型系统一个都拦不住：
 *
 * 1. 归属过滤。收进别号的文章，等于把「复旦大学」的活动算到「上海交大」头上，
 *    而且从此每一轮都去采那些号——界面上只表现为「多了些不相干的文章」。
 * 2. 去重键。键的算法必须和 articleUrlKey 完全一致。两处一旦走偏，
 *    每采一篇就把同一批文章重新入队一次，队列越采越长，永远清不完，
 *    而界面上的数字只会显示「待采 3000」，看不出是重复。
 *
 * 先编译：node node_modules/typescript/bin/tsc -p tsconfig.test.json
 * 再运行：node --test tests/benchmark-article-links.test.cjs
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')

const { openDatabase } = require('../.test-out/main/db/database.js')
const { extractArticleRefsFromHtml } = require('../.test-out/main/services/benchmark/page.js')
const { articleUrlKey } = require('../.test-out/shared/benchmark.js')
const { enqueueArticle, pendingArticles } = require('../.test-out/main/db/dao/benchmarkDao.js')

/** 与正文页里真实出现的写法一致：href 上的 & 写成 &amp;，__biz 的 = 写成 %3D */
const PAGE = `
<div id="js_content">
  <p>……正文……</p>
  <p>往期回顾：</p>
  <a href="https://mp.weixin.qq.com/s?__biz=MzU0ODc2NTM0OQ%3D%3D&amp;mid=2650000001&amp;idx=1&amp;sn=aaa&amp;chksm=bb#rd">新生报到指南</a>
  <a href="https://mp.weixin.qq.com/s?__biz=MzU0ODc2NTM0OQ%3D%3D&amp;mid=2650000002&amp;idx=1&amp;sn=ccc">宿舍分配说明</a>
  <a href="https://mp.weixin.qq.com/s?__biz=MzU0ODc2NTM0OQ%3D%3D&amp;mid=2650000001&amp;idx=1&amp;sn=aaa">同一篇，重复出现</a>
  <a href="https://mp.weixin.qq.com/s?__biz=OTHERBIZ%3D%3D&amp;mid=2650007777&amp;idx=1&amp;sn=ddd">友号互推</a>
  <a href="https://mp.weixin.qq.com/s/AbCdEfGhIjK">短链，没有 biz</a>
</div>
`

test('extractArticleRefsFromHtml：只收同号文章，友号与短链一律不要', () => {
  const refs = extractArticleRefsFromHtml(PAGE, 'MzU0ODc2NTM0OQ==')
  assert.equal(refs.length, 2, '两篇同号的，友号和短链都不该进来')
  assert.deepEqual(
    refs.map((r) => r.key),
    ['MzU0ODc2NTM0OQ==:2650000001:1', 'MzU0ODc2NTM0OQ==:2650000002:1']
  )
})

test('extractArticleRefsFromHtml：去重键必须与 articleUrlKey 完全一致', () => {
  // 这一条是整个滚雪球的地基。键的拼法各处自己写一份，迟早有一处会漂，
  // 漂了之后的表现是「同一篇文章反复入队」，从界面上完全看不出来。
  const refs = extractArticleRefsFromHtml(PAGE, 'MzU0ODc2NTM0OQ==')
  for (const r of refs) {
    assert.equal(r.key, articleUrlKey(r.url), `键与 articleUrlKey 不一致: ${r.url}`)
  }
})

test('extractArticleRefsFromHtml：还原 &amp;，并去掉 #rd 锚点', () => {
  const [first] = extractArticleRefsFromHtml(PAGE, 'MzU0ODc2NTM0OQ==')
  assert.ok(!first.url.includes('&amp;'), '&amp; 必须还原成 &，否则 __biz 取不出来')
  assert.ok(first.url.startsWith('https://mp.weixin.qq.com/s?__biz='), '缺协议头会让 articleUrlKey 直接返回 null')
  assert.ok(!first.url.includes('#'), '锚点要去掉，否则同一篇会以两种地址入队')
})

test('extractArticleRefsFromHtml：不传 ownBiz 时全部收下（合集接口那条路要用）', () => {
  const refs = extractArticleRefsFromHtml(PAGE, '')
  assert.equal(refs.length, 3, '不限 biz 时，友号那篇也算有效链接')
})

test('extractArticleRefsFromHtml：页面没有往期链接时返回空数组，不抛异常', () => {
  assert.deepEqual(extractArticleRefsFromHtml('', 'X'), [])
  assert.deepEqual(extractArticleRefsFromHtml('<div>正文而已</div>', 'X'), [])
})

test('enqueueArticle：同一篇文章采多少次都只入队一份', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'infoagent-links-'))
  const db = openDatabase(join(dir, 'links.db'))
  // 必须先 close 再删目录：Windows 上文件句柄没放，rmSync 会 EBUSY
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const refs = extractArticleRefsFromHtml(PAGE, 'MzU0ODc2NTM0OQ==')
  let added = 0
  for (const r of refs) {
    if (enqueueArticle(db, { urlKey: r.key, url: r.url, sourceId: null, hintSchool: '复旦大学' })) {
      added += 1
    }
  }
  assert.equal(added, 2)

  // 第二篇采回来的是同一批链接——这是真实情况，每篇文末都有同样的「往期回顾」
  for (const r of refs) {
    assert.equal(
      enqueueArticle(db, { urlKey: r.key, url: r.url, sourceId: null, hintSchool: '复旦大学' }),
      false,
      '重复入队会让队列永远清不完'
    )
  }
  assert.equal(pendingArticles(db, 100).length, 2)
})
