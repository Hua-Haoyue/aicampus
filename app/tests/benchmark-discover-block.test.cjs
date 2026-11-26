'use strict'
/**
 * 「被搜索引擎拦住」和「这个号不存在」必须分开。
 *
 * 这两件事在数据上长得几乎一样：都是零条链接。早先只按「页面上有没有验证码字样」
 * 判断，而百度被拦时是 302 到 wappass 的图形验证页——响应码 200、正文 1.4KB、
 * 标题写着「百度安全验证」。字样对不上，于是整轮搜索被当成「号名猜错了」，
 * 用户拿着一个本来正确的号名反复改，配额烧光、越弄越乱。
 *
 * 这里的三个用例钉住的正是那条分界：重定向、短页面、正常结果。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')

const { openDatabase } = require('../.test-out/main/db/database.js')
const { discoverSchool } = require('../.test-out/main/services/benchmark/discover.js')
const { markProspect, upsertProspects, listProspects } = require('../.test-out/main/db/dao/benchmarkDao.js')

const HIT = (mid) =>
  `https://mp.weixin.qq.com/s?__biz=MjM5NDI0ODE2MQ==&mid=${mid}&idx=1&sn=abc&chksm=def`

/** 正常结果页：1.8MB 上下，嵌着十来条文章链接 */
function resultPage(n) {
  const links = Array.from({ length: n }, (_, i) => `<a href="${HIT(2650830000 + i)}">x</a>`).join('\n')
  return `<html><body>${links}<script>var x="${'y'.repeat(9000)}"</script></body></html>`
}

/** 百度验证页的真实长相：1.4KB，标题「百度安全验证」，没有一条链接 */
const CAPTCHA_PAGE = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>百度安全验证</title><link rel="stylesheet" href="https://ppui-static-wap.cdn.bcebos.com/static/touch"></head>
<body><div>请完成下方验证后继续操作</div></body></html>`

function stubFetch(impl) {
  const prev = globalThis.fetch
  globalThis.fetch = impl
  return () => {
    globalThis.fetch = prev
  }
}

function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'zhishu-disc-'))
  const db = openDatabase(join(dir, 'test.db'))
  return Promise.resolve(fn(db)).finally(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
}

test('被 302 到验证页：判成被拦，不写成「号名不对」', async () => {
  await withDb(async (db) => {
    const restore = stubFetch(async () => ({
      ok: true,
      status: 200,
      // 关键：最终 URL 是验证页，正文也是验证页
      url: 'https://wappass.baidu.com/static/captcha/tuxing_v2.html?ak=1&backurl=x',
      text: async () => CAPTCHA_PAGE
    }))
    try {
      const r = await discoverSchool(db, { school: '同济大学', accounts: ['社彩同济'], limit: 1 })
      assert.equal(r.blocked, true)
      assert.equal(r.accepted, 0)
      // 提示里必须点明是搜索引擎在拦，否则用户会去改号名
      assert.match(r.message, /验证码/)
      const p = listProspects(db, '同济大学').find((x) => x.accountName === '社彩同济')
      assert.equal(p.status, 'blocked')
      assert.match(p.note, /验证码/)
    } finally {
      restore()
    }
  })
})

test('验证页没重定向、只有 1.4KB：也算被拦，不算空结果', async () => {
  await withDb(async (db) => {
    const restore = stubFetch(async () => ({
      ok: true,
      status: 200,
      url: 'https://m.baidu.com/s?word=site%3Amp.weixin.qq.com',
      text: async () => CAPTCHA_PAGE
    }))
    try {
      const r = await discoverSchool(db, { school: '同济大学', accounts: ['社彩同济'], limit: 1 })
      assert.equal(r.blocked, true)
      assert.equal(r.accepted, 0)
    } finally {
      restore()
    }
  })
})

test('正常结果页：链接照旧入队，prospect 记成 found', async () => {
  await withDb(async (db) => {
    const restore = stubFetch(async () => ({
      ok: true,
      status: 200,
      url: 'https://m.baidu.com/s?word=site%3Amp.weixin.qq.com',
      text: async () => resultPage(11)
    }))
    try {
      const r = await discoverSchool(db, { school: '同济大学', accounts: ['社彩同济'], limit: 1 })
      assert.equal(r.blocked, false)
      assert.equal(r.accepted, 11)
      const p = listProspects(db, '同济大学').find((x) => x.accountName === '社彩同济')
      assert.equal(p.status, 'found')
      assert.equal(p.hitCount, 11)
    } finally {
      restore()
    }
  })
})

test('一次拦截不该抹掉「这个号之前找到过」的结论', async () => {
  await withDb(async (db) => {
    upsertProspects(db, '同济大学', [{ name: '社彩同济', category: 'student_union' }])
    markProspect(db, '同济大学', '社彩同济', { status: 'found', hitCount: 11, note: '新入队 11 篇' })
    markProspect(db, '同济大学', '社彩同济', {
      status: 'blocked',
      hitCount: 0,
      note: '撞上百度验证码'
    })
    const p = listProspects(db, '同济大学').find((x) => x.accountName === '社彩同济')
    assert.equal(p.status, 'found')
    assert.equal(p.hitCount, 11)
    // 但这轮确实试过，时间与原因要留下
    assert.match(p.note, /验证码/)
    assert.ok(p.lastTriedAt)
  })
})
