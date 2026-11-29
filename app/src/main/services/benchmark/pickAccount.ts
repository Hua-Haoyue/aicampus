/**
 * 从后台搜索返回的候选里挑出「就是这个号」。
 *
 * 单独成一个文件，只因为它值得被测试：75 个号能不能过，一半取决于这一处。
 * 而 mpadmin.ts 引了 electron，测试环境里 require 不进来。
 */

export interface MpAccountHit {
  fakeid: string
  nickname: string
  alias: string
}

/**
 * 两个判据，号名优先。
 *
 * 库里登记的号一大半不叫校名——「漕泾镇总工会」「文都比邻考研」「沪上学习」
 * 都挂在某所学校下面，它们的名字里根本没有「东华」「复旦」。早先只认校名
 * 主干，于是这些号每次都是「搜到 5 个候选，挑不出」。
 *
 * 号名是用户从后台抄下来的全名，比校名可靠得多；校名降为辅助判据，
 * 用来在同名候选里偏向前者。搜「复旦大学」会同时返回复旦附中、复旦学报、
 * 复旦管院，这部分靠负分挡掉。
 */
export function pickAccount(
  hits: MpAccountHit[],
  school: string,
  accountName = ''
): MpAccountHit | null {
  if (!hits.length) return null
  const core = school
    .replace(/(大学|学院|学校|职业技术)/g, '')
    .replace(/^上海/, '')
    .trim()
  const acct = accountName.replace(/\s/g, '')
  const scored = hits.map((h) => {
    const name = (h.nickname || '').replace(/\s/g, '')
    let score = 0
    // 后台返回的名字和登记的一模一样，这就是它
    if (acct) {
      if (name === acct) score += 40
      else if (acct.length >= 3 && name.includes(acct)) score += 25
      else if (name.length >= 4 && acct.includes(name)) score += 18
    }
    if (core && name.includes(core)) score += 12
    if (school && name.includes(school)) score += 8
    if (/(学生会|研究生会|团委|共青团|社团|青年|学生会联合会|研究生会主席团)/.test(name)) score += 3
    // 附中、附小、学报、出版社都不是我们要的校园活动号
    if (/(附中|附小|附属|学报|出版社|期刊|杂志社|继续教育|网络教育|自考)/.test(name)) score -= 15
    return { h, score }
  })
  scored.sort((a, b) => b.score - a.score)
  return scored[0].score > 0 ? scored[0].h : null
}
