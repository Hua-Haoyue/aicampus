'use strict'
/**
 * 后台搜号之后，「挑哪个候选」的回归测试。
 *
 * 这几条用例都是从真实的导出日志里抄下来的，不是编的：
 * 11-27 夜里那轮 75 个号，第 1 个「漕泾镇总工会」（挂东华大学名下）
 * 搜到 5 个候选却挑不出，直接跳过——因为它名字里没有「东华」。
 * 这类非校名号（工会、考研机构、学习号）在库里占了一大半，
 * 所以这一处判据错了，等于大半库都是空的。
 */

const assert = require('node:assert/strict')
const { pickAccount } = require('../.test-out/main/services/benchmark/pickAccount.js')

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

const hit = (nickname) => ({ fakeid: `f-${nickname}`, nickname, alias: '' })

run('非校名号：漕泾镇总工会挂在东华大学名下也能挑中', () => {
  const hits = [hit('漕泾镇总工会'), hit('漕泾镇'), hit('上海漕泾')]
  const got = pickAccount(hits, '东华大学', '漕泾镇总工会')
  assert.ok(got, '应该挑得出，不能是 null')
  assert.equal(got.nickname, '漕泾镇总工会')
})

run('考研机构号：文都比邻挂在某校名下也能挑中', () => {
  const hits = [hit('文都比邻考研'), hit('文都教育')]
  const got = pickAccount(hits, '上海大学', '文都比邻考研')
  assert.equal(got && got.nickname, '文都比邻考研')
})

run('同名干扰：搜「重庆复旦中学」不能挑成「复旦大学」', () => {
  // 学校字段填的是复旦大学，校名判据会把「复旦大学」拉高；号名精确命中必须压过它
  const hits = [hit('复旦大学'), hit('重庆复旦中学'), hit('复旦大学附属中学')]
  const got = pickAccount(hits, '复旦大学', '重庆复旦中学')
  assert.equal(got && got.nickname, '重庆复旦中学')
})

run('附中与学报要挡掉：搜「复旦大学」取本校号', () => {
  const hits = [hit('复旦大学附属中学'), hit('复旦学报'), hit('复旦大学')]
  const got = pickAccount(hits, '复旦大学', '复旦大学')
  assert.equal(got && got.nickname, '复旦大学')
})

run('没有号名时退回校名判据（旧调用方式仍可用）', () => {
  const hits = [hit('同济大学学生会'), hit('同济大学附属同济医院')]
  const got = pickAccount(hits, '同济大学')
  assert.equal(got && got.nickname, '同济大学学生会')
})

run('候选与登记完全无关时返回 null，不许硬取第一条', () => {
  const hits = [hit('人民日报'), hit('央视新闻')]
  assert.equal(pickAccount(hits, '北京大学', '北大青年'), null)
})

run('空候选返回 null', () => {
  assert.equal(pickAccount([], '复旦大学', '复旦大学'), null)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
