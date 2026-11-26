/**
 * 灵感库：把 450 场活动摊成能读的卡片，而不是一张需要自己比对的表。
 *
 * 三个设计上的取舍：
 *
 * 1. 一句话结论放在标题下面，分数放在左边。
 *    用户不是来查分数的，是来判断「这场值不值得看」。分数只是排序依据，
 *    真正让他决定点开的是那句「有收尾稿、规模约 2600 人；照搬门槛低」。
 *
 * 2. 分数用「前 12%」而不是「88 分」。
 *    绝对分算出来普遍挤在 40-60 之间（库里的稿子大多只发过一篇、没写规模），
 *    写「61 分」看起来像不及格；写「450 场里排前 3%」才说得清它到底好不好。
 *    两个数都给了，明细里还能看到绝对分。
 *
 * 3. 「我想办……」是入口，不是搜索框。
 *    用户脑子里想的是「我们要搞个知识竞赛，怎么搞」，不是「知识竞赛」四个字。
 *    所以输入框接受整句话，主进程会先认活动类型、再认主题词。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Empty, Input, Segmented, Spin, Tag, Tooltip, message } from 'antd'
import {
  BulbOutlined,
  CloseOutlined,
  DownOutlined,
  ReloadOutlined,
  RightOutlined
} from '@ant-design/icons'
import type {
  BenchIdeaInfo,
  BenchInsightItem,
  BenchInsightPage
} from '../../../shared/benchmark'
import './insight.css'

const DAY_OPTIONS = [
  { label: '近一月', value: 30 },
  { label: '近三月', value: 90 },
  { label: '近半年', value: 180 },
  { label: '近一年', value: 365 },
  { label: '全部', value: 0 }
]

const SORT_OPTIONS = [
  { label: '智能评估', value: 'score' },
  { label: '最新', value: 'time' },
  { label: '反响', value: 'buzz' }
]

const SCOPE_OPTIONS = [
  { label: '全部', value: 'all' },
  { label: '只看外校', value: 'other' },
  { label: '只看本校', value: 'home' }
]

const QUICK = ['知识竞赛', '迎新晚会', '音乐节', '运动会', '志愿服务', '辩论赛']

function dayText(it: BenchInsightItem): string {
  const raw = it.startAt || it.publishedAt || ''
  return raw ? raw.slice(0, 10) : '时间未写'
}

/** 分数区间决定徽章的重量：高的给足颜色，低的不刺眼但也不藏 */
function scoreTone(total: number): string {
  if (total < 0) return 'none'
  if (total >= 70) return 'high'
  if (total >= 55) return 'mid'
  return 'low'
}

/**
 * 名次文案。
 *
 * 头部给准确名次（「第 3 名」），往后只给区间（「前 12%」）——
 * 徽章只有 58px 宽，「第 437 名」放不下，而「前 96%」也没人想看。
 */
function rankText(rank: number, total: number): string {
  if (rank <= 0 || total <= 0) return '待评估'
  if (rank <= 10) return `第 ${rank} 名`
  const pct = Math.ceil((rank / total) * 100)
  return `前 ${pct}%`
}

export function InsightPanel(): JSX.Element {
  const [query, setQuery] = useState('')
  const [days, setDays] = useState(0)
  const [sort, setSort] = useState<'score' | 'time' | 'buzz'>('score')
  const [scope, setScope] = useState<'all' | 'other' | 'home'>('all')
  const [data, setData] = useState<BenchInsightPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [openId, setOpenId] = useState<number | null>(null)
  const [ideas, setIdeas] = useState<BenchIdeaInfo[]>([])
  /**
   * 一次取多少条。450 场全渲染会让首屏卡一下，尤其每张卡片还带三个进度条。
   * 先给 60，用户翻到底再点「再看 60 条」——比一次塞 450 条更像在翻册子。
   */
  const [size, setSize] = useState(60)
  /** 同一次会话里最多自动重算一次，避免每次改筛选都跑一秒的计算 */
  const autoRecalc = useRef(false)

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      let page = await window.api.benchInsights({
        query: query.trim() || undefined,
        days,
        sort,
        scope,
        limit: size
      })
      /*
       * 升级上来的库、或者刚抽完新文章时，分数全是 -1（待评估）。
       * 这时列表会按「-1」排，用户看到的是乱七八糟的顺序，还会以为是数据坏了。
       * 所以第一次发现有待评的就当场算一遍——纯本地，454 场约一秒。
       */
      if (page.pending > 0 && !autoRecalc.current) {
        autoRecalc.current = true
        await window.api.benchRecalcInsights()
        page = await window.api.benchInsights({
          query: query.trim() || undefined,
          days,
          sort,
          scope,
          limit: size
        })
      }
      setData(page)
    } catch (error) {
      message.error(`读取失败：${(error as Error).message}`)
    } finally {
      setLoading(false)
    }
  }, [query, days, sort, scope, size])

  // 输入停顿 450ms 再查：每次按键都查一次，主进程要扫 1700 篇正文，会明显卡顿
  useEffect(() => {
    const timer = setTimeout(() => void load(), 450)
    return () => clearTimeout(timer)
  }, [load])

  const loadIdeas = useCallback(async (): Promise<void> => {
    try {
      setIdeas(await window.api.benchIdeaList())
    } catch {
      /* 想法清单读失败不影响主流程，静默即可 */
    }
  }, [])

  useEffect(() => {
    void loadIdeas()
  }, [loadIdeas])

  const remember = async (text: string): Promise<void> => {
    const clean = text.trim()
    if (!clean) return
    await window.api.benchIdeaSave(clean)
    await loadIdeas()
    message.success(`记住了：「${clean}」`)
  }

  const forget = async (id: number): Promise<void> => {
    await window.api.benchIdeaRemove(id)
    await loadIdeas()
  }

  const recalcNow = async (): Promise<void> => {
    const r = await window.api.benchRecalcInsights()
    message.success(r.message)
    await load()
  }

  const items = data?.items ?? []
  const total = data?.total ?? 0
  const searching = query.trim().length > 0

  const emptyText = useMemo(() => {
    if (!data) return '正在读库…'
    if (searching) return `没找到和「${query.trim()}」相关的活动`
    if (days > 0) return '这个时间范围里还没有活动，换个范围或点「全部」看看'
    return '库里还没有抽取过活动，先去「采集」把正文和字段补上'
  }, [data, searching, query, days])

  return (
    <div className="insp">
      <div className="insp-hero">
        <div className="insp-hero-title">
          <BulbOutlined /> 我想办一场……
        </div>
        <div className="insp-hero-sub">
          写下想办的活动，或者只说想达到什么效果。会从库里找出别人办过的同类活动，
          连带「发了多少篇、有没有收尾稿、能不能搬」一起给你看。
        </div>
        <Input
          size="large"
          allowClear
          className="insp-input"
          placeholder="比如：知识竞赛 / 想办个能吸引新生的活动 / 荧光夜跑"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onPressEnter={() => void load()}
          prefix={<BulbOutlined className="insp-input-icon" />}
        />
        <div className="insp-chips">
          <span className="insp-chips-label">常搜</span>
          {QUICK.map((w) => (
            <button key={w} type="button" className="insp-chip" onClick={() => setQuery(w)}>
              {w}
            </button>
          ))}
          {query.trim() ? (
            <button
              type="button"
              className="insp-chip insp-chip-save"
              onClick={() => void remember(query)}
            >
              记住这个想法
            </button>
          ) : null}
        </div>
        {ideas.length ? (
          <div className="insp-chips insp-chips-ideas">
            <span className="insp-chips-label">我的想法</span>
            {ideas.map((idea) => (
              <span key={idea.id} className="insp-idea">
                <button type="button" className="insp-idea-text" onClick={() => setQuery(idea.text)}>
                  {idea.text}
                </button>
                <button
                  type="button"
                  className="insp-idea-del"
                  title="删掉"
                  onClick={() => void forget(idea.id)}
                >
                  <CloseOutlined />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="insp-bar">
        <Segmented
          size="small"
          value={days}
          options={DAY_OPTIONS}
          onChange={(v) => setDays(Number(v))}
        />
        <Segmented
          size="small"
          value={sort}
          options={SORT_OPTIONS}
          onChange={(v) => setSort(v as 'score' | 'time' | 'buzz')}
        />
        <Segmented
          size="small"
          value={scope}
          options={SCOPE_OPTIONS}
          onChange={(v) => setScope(v as 'all' | 'other' | 'home')}
        />
        <span className="insp-count">
          {loading ? '筛选中…' : searching ? `命中 ${total} 场` : `共 ${total} 场`}
        </span>
        <Tooltip title="采集或重抽之后分数会过时，点这里按现在的数据重算">
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void recalcNow()}>
            重算评分
          </Button>
        </Tooltip>
      </div>

      {data?.fallbackNote ? <div className="insp-fallback">{data.fallbackNote}</div> : null}

      <Spin spinning={loading && !items.length}>
        {items.length ? (
          <>
          <div className="insp-list">
            {items.map((it) => {
              const open = openId === it.articleId
              return (
                <article key={it.articleId} className={`insp-card${open ? ' is-open' : ''}`}>
                  <div className="insp-card-head" onClick={() => setOpenId(open ? null : it.articleId)}>
                    <div className={`insp-score tone-${scoreTone(it.total)}`}>
                      <div className="insp-score-num">{it.total < 0 ? '—' : it.total}</div>
                      <div className="insp-score-sub">
                        {it.total < 0 ? '待评估' : rankText(it.rank, it.rankTotal)}
                      </div>
                    </div>
                    <div className="insp-body">
                      <h3 className="insp-title">
                        {it.title || '（无标题）'}
                        {it.isHome ? <Tag className="insp-tag-home">本校</Tag> : null}
                        {it.clusterSize > 1 ? (
                          <Tag className="insp-tag-cluster">{it.clusterSize} 篇</Tag>
                        ) : null}
                        {it.match ? (
                          <Tag className="insp-tag-match">
                            相关 {it.match.score}
                            {it.match.hits.length ? ` · ${it.match.hits.slice(0, 2).join('、')}` : ''}
                          </Tag>
                        ) : null}
                      </h3>
                      <div className="insp-meta">
                        <span className="insp-school">{it.school || '学校未识别'}</span>
                        <span>{it.kind || '未分类'}</span>
                        <span>{dayText(it)}</span>
                        {it.location ? <span className="insp-ellipsis">{it.location}</span> : null}
                      </div>
                      {it.note ? <p className="insp-note">{it.note}</p> : null}
                      {it.total >= 0 ? (
                        <div className="insp-bars">
                          {it.parts.map((p) => (
                            <span key={p.key} className="insp-bar-item">
                              <span className="insp-bar-label">{p.label}</span>
                              <span className="insp-bar-track">
                                <span
                                  className={`insp-bar-fill key-${p.key}`}
                                  style={{ width: `${Math.max(2, Math.min(100, p.score))}%` }}
                                />
                              </span>
                              <span className="insp-bar-num">{p.score}</span>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <p className="insp-note insp-note-dim">
                          这篇还没抽取活动字段，点开可以直接读原文。
                        </p>
                      )}
                    </div>
                    <span className="insp-arrow">{open ? <DownOutlined /> : <RightOutlined />}</span>
                  </div>

                  {open ? (
                    <div className="insp-card-body">
                      {it.parts.length ? (
                        <div className="insp-block">
                          <div className="insp-block-title">凭什么这么评</div>
                          {it.parts.map((p) => (
                            <div key={p.key} className="insp-why">
                              <b>{p.label}</b>
                              <span>{p.why}</span>
                            </div>
                          ))}
                          <div className="insp-why insp-why-note">
                            <span>
                              分数只说明「这件事办得有多像样」，不代表质量高低。
                              微信网页端不再公布阅读量，所以反响是按推文篇数、收尾稿、规模这些
                              看得见的证据算的，每一项上面都写明了依据。
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {it.siblings.length ? (
                        <div className="insp-block">
                          <div className="insp-block-title">同一场活动的其它推文</div>
                          {it.siblings.map((s) => (
                            <div key={s.id} className="insp-sib">
                              <span className="insp-sib-date">{(s.publishedAt ?? '').slice(0, 10)}</span>
                              <span className="insp-sib-title">{s.title}</span>
                            </div>
                          ))}
                        </div>
                      ) : null}

                      {it.highlights.length ? (
                        <div className="insp-block">
                          <div className="insp-block-title">这场活动的特色环节</div>
                          <div className="insp-highlights">
                            {it.highlights.slice(0, 8).map((h, i) => (
                              <span key={i} className="insp-highlight">
                                {h}
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      <div className="insp-actions">
                        <Button size="small" type="primary" onClick={() => void window.api.appOpenExternal(it.url)}>
                          读原文
                        </Button>
                        <Button size="small" onClick={() => void remember(it.title)}>
                          记进我的想法
                        </Button>
                        {it.scale ? <span className="insp-scale">原文写的是：{it.scale}</span> : null}
                      </div>
                    </div>
                  ) : null}
                </article>
              )
            })}
          </div>
          {total > items.length ? (
            <div className="insp-more">
              <Button onClick={() => setSize(size + 60)}>
                再看 60 条（还剩 {total - items.length}）
              </Button>
            </div>
          ) : null}
          </>
        ) : (
          <Empty className="insp-empty" description={emptyText} />
        )}
      </Spin>
    </div>
  )
}
