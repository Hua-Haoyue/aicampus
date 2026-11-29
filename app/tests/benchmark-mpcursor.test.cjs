'use strict'
/**
 * 后台导出的断点。
 *
 * 这个值一旦丢了，第二轮导出就会从 begin=0 重来：额度烧在同一批前几百条上，
 * 库里去重后新入队 0 篇，人看到的是「跑了一轮什么都没变」，而且永远走不到
 * 第 600 条以后。所以它值得有一条自己的测试。
 *
 * -1 是哨兵：这个号已经采完，下一轮别再花配额。
 */

const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')

const { benchmarkMigrations } = require('../.test-out/main/db/benchmarkSchema.js')
const { getMpCursor, setMpCursor, upsertSource } = require('../.test-out/main/db/dao/benchmarkDao.js')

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

function freshDb() {
  const db = new DatabaseSync(':memory:')
  for (const m of benchmarkMigrations) for (const sql of m.up) db.exec(sql)
  return db
}

run('新号默认从 0 开始、没有 fakeid', () => {
  const db = freshDb()
  const id = upsertSource(db, { name: '复旦大学学生会', school: '复旦大学', category: 'student_union' })
  assert.deepEqual(getMpCursor(db, id), { begin: 0, fakeid: '' })
})

run('存了断点就能读回来，fakeid 一起留住', () => {
  const db = freshDb()
  const id = upsertSource(db, { name: '复旦大学学生会', school: '复旦大学', category: 'student_union' })
  setMpCursor(db, id, 240, 'MzA5NDk2')
  assert.deepEqual(getMpCursor(db, id), { begin: 240, fakeid: 'MzA5NDk2' })
})

run('采完标 -1，不会被当成 0 重新采', () => {
  const db = freshDb()
  const id = upsertSource(db, { name: '复旦研究生会', school: '复旦大学', category: 'student_union' })
  setMpCursor(db, id, 300, 'MzA1')
  setMpCursor(db, id, -1)
  const cur = getMpCursor(db, id)
  assert.equal(cur.begin, -1)
  // 只更新位置时，之前记下的 fakeid 不能被冲掉
  assert.equal(cur.fakeid, 'MzA1')
})

run('断点只影响自己那条源', () => {
  const db = freshDb()
  const a = upsertSource(db, { name: '甲号', school: '甲大学', category: 'student_union' })
  const b = upsertSource(db, { name: '乙号', school: '乙大学', category: 'student_union' })
  setMpCursor(db, a, 500, 'fa')
  assert.equal(getMpCursor(db, b).begin, 0)
  assert.equal(getMpCursor(db, a).begin, 500)
})

run('不存在的源不会抛错，按「从头开始」处理', () => {
  const db = freshDb()
  assert.deepEqual(getMpCursor(db, 99999), { begin: 0, fakeid: '' })
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
