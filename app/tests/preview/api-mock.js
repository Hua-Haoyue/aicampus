/*
 * 渲染层预览用的 window.api 假实现。
 *
 * 目的只有一个：让界面在没有 Electron 主进程的浏览器里也能挂载、跑起来，
 * 好让 Playwright 截图与抓控制台报错。它不模拟业务语义，默认返回空值，
 * 因此"因为没数据所以显示空状态"是预期结果，不算缺陷。
 *
 * 通过 page.add_init_script 注入，早于 React 挂载执行。
 */
;(() => {
  // 运行到调用时才读：注入脚本的先后顺序不可控，提前读会拿到 undefined
  const mode = () => window.__MOCK_MODE__ || 'empty'

  const empty = {
    appInfo: { version: '1.0.7', userDataPath: 'C:\\Users\\demo\\AppData\\Roaming\\zhishu', platform: 'win32', electron: '44.0.0', chrome: '140.0.0' },
    settingsGet: { aiConfigured: false },
    settingsSet: { ok: true },
    aiProvidersList: [],
    aiStatus: { configured: false },
    mailProvidersList: [],
    accountsList: [],
    mailSyncStatus: [],
    mailFolders: [],
    mailTagDefinitionsList: [],
    mailList: { items: [], total: 0 },
    tagPreferencesGet: {},
    todoSnapshot: { lists: [], items: [] },
    panelSources: [],
    panelKeywordProfile: [],
    dailySourcesGet: [],
    dailyStatus: { running: false },
    // 写操作返回的是 {ok}，不是数组：给 [] 会让界面以为失败（输入框不清空、弹「添加失败」）
    todoCreateItem: { ok: true },
    todoCreateList: { ok: true },
    todoUpdateItem: { ok: true },
    todoUpdateList: { ok: true },
    todoDeleteItem: { ok: true },
    todoDeleteList: { ok: true },
    todoToggleItem: { ok: true },
    todoBatch: { ok: true },
    // IM 这几个返回的是对象而不是数组：给成 [] 会让聊天记录页在 .checks.map 上崩。
    imDoctor: { ok: true, database: 'demo', fts: true, checks: [], hints: [] },
    imMessages: { items: [], total: 0 },
    imSearch: { items: [], total: 0, mode: 'fts' },
    imDigest: { date: '2026-01-01', markdown: '', counts: {} },
    imInsights: [],
    imSessions: [],
    imQqSources: [],
    // 形状要照抄 ZhihuStatus：少一个 tags 数组，设置页的账号区就会整块崩掉
    zhihuStatus: {
      loggedIn: false,
      lastSyncAt: null,
      lastError: '',
      recommendCount: 12,
      counterCount: 6,
      todayRecommendCount: 0,
      todayCounterCount: 0,
      tags: [],
      count: 6,
      todayCount: 0
    },
    counterToday: null,
    benchmarkSchools: [],
    benchmarkArticles: [],
    benchmarkBrief: null,
    benchmarkStats: null
  }

  // 主进程返回的是对象/结构体时，空数组会让界面在 .xxx.length 上崩掉，
  // 所以这里按真实类型补齐字段（形状取自 src/shared/benchmark.ts）。
  const structured = {
    benchAudit: { suspicious: [], articleCount: 0, offTopic: [] },
    benchStats: { sources: 0, articles: 0, activities: 0, deleted: 0, pending: 0, unparsed: 0, unreachable: 0 },
    benchSchoolList: [],
    benchKinds: [],
    benchTags: [],
    benchSources: [],
    benchList: { items: [], total: 0 },
    benchBrief: { total: 0, items: [], bySchool: [], byKind: [], byMonth: [] },
    agentPolicyGet: {
      readDomains: ['email', 'info', 'item', 'reminder', 'daily', 'article'],
      writeAuto: ['create_item', 'update_item', 'route_info', 'route_article', 'save_info', 'mail_flags', 'create_reminder', 'learn_memory', 'set_category'],
      writeConfirm: ['delete_item', 'delete_reminder', 'propose_rule', 'reconfirm_memory'],
      writeDeny: [],
      learningEnabled: true,
      backgroundEnabled: true,
      memoryFreshnessDays: 30,
      timeZone: 'Asia/Shanghai'
    },
    agentRulesList: [],
    agentBackgroundList: [],
    agentMemoryList: [],
    cognitionMemoryList: [],
    panelOverview: { recommendations: [], sources: [], generatedAt: null },
    dailyList: [],
    materialsList: { folders: [], items: [] },
    todoSnapshot: { lists: [], items: [] }
  }

  // __DEMO__ 由 shoot.py 从 resources/demo.db 导出的真实数据注入（见 gen-demo-data.cjs）。
  // 有真数据时优先用它：空界面看不出长标题挤断、列表溢出这类问题。
  // __FIXTURES__ 是 fixtures.js 里的合成数据，补上 demo.db 覆盖不到的页面
  // （邮件 / 面板 / 待办 / 资料 / 日报），同样只在 demo 模式下生效。
  const fixed = (name) => {
    if (window.__DEMO__ && name in window.__DEMO__) return window.__DEMO__[name]
    if (mode() === 'demo' && window.__FIXTURES__ && name in window.__FIXTURES__) return window.__FIXTURES__[name]
    return name in structured ? structured[name] : name in empty ? empty[name] : undefined
  }

  window.api = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined
        if (prop === 'then' || prop === 'constructor') return undefined
        // 订阅类接口是同步的：返回取消订阅函数，effect 会拿它当 cleanup。
        // 全项目只有 benchOnProgress 一个（preload/benchmark.ts），返回 Promise 会让 React 崩。
        if (/On[A-Z]/.test(prop)) return () => () => {}
        // error 模式：模拟主进程异常（数据库锁死、IPC 挂掉）。
        // 用来检查「后端坏了」时界面是给出说明，还是一片空白 / 永远转圈。
        if (mode() === 'error') return () => Promise.reject(new Error('模拟：主进程没有响应'))
        // crash 模式：故意返回形状错误的数据（本该是数组的字段给 null）。
        // 两个用途：
        //   1. 回归：界面必须撑住，不能因为一个字段缺失就整块崩掉；
        //   2. 当初验证错误边界时就是靠这组数据——资料页曾在 folders.reduce 上抛异常，
        //      截图确认了「只崩这一块、侧栏还在、给出重试」，之后才把代码加固到现在这样。
        if (mode() === 'crash') {
          if (prop === 'materialsList') return () => Promise.resolve({ folders: null, items: null })
          if (prop === 'todoSnapshot') return () => Promise.resolve({ lists: null, items: null })
        }
        return (..._args) => {
          // 记账：某些断言只关心「有没有真的调到这个接口」（例如输入法组合态下
          // 回车不该触发提交），返回值是什么反而无所谓。
          if (window.__API_LOG__) window.__API_LOG__.push(prop)
          const v = fixed(prop)
          return Promise.resolve(v === undefined ? [] : v)
        }
      }
    }
  )

  // 引导页只在第一次出现；巡检其它页面时先当作已看过
  if (!window.__KEEP_GUIDE__) {
    try {
      localStorage.setItem('zhishu:onboarded:v1', '1')
    } catch {
      /* 隐私模式下写不进去，忽略即可 */
    }
  }
})()
