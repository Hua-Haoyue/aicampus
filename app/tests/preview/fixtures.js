/*
 * 渲染层巡检用的合成数据（邮件 / 面板 / 待办 / 资料 / 日报）。
 *
 * 为什么需要它：对标页有 resources/demo.db 可以导出真数据，其余页面在预览里
 * 永远只有空状态。空状态看不出真正的问题——长标题把表格挤变形、三个标签换行、
 * 一屏塞不下的统计条、深色下对比度不够的次要文字，这些都必须有内容才暴露。
 *
 * 数据是编的，但形状严格照抄 src/shared 下的类型；日期相对现在生成，
 * 这样「今天 / 最近 7 天 / 已逾期」这类分组永远有内容，不会因为时间流逝而变空。
 */
;(() => {
  const now = Date.now()
  const iso = (hoursAgo) => new Date(now - hoursAgo * 3600 * 1000).toISOString()
  const day = (daysFromNow, hour = 18) => {
    const d = new Date(now + daysFromNow * 86400 * 1000)
    d.setHours(hour, 0, 0, 0)
    return d.toISOString()
  }

  // ---------- 邮件 ----------

  const accountA = {
    accountId: 1,
    provider: 'imap',
    label: '学校邮箱',
    address: 'zhishu.demo@university.edu.cn',
    folders: [
      { folder: 'INBOX', total: 14, unread: 9 },
      { folder: 'Sent', total: 6, unread: 0 },
      { folder: 'Archive', total: 3, unread: 0 }
    ],
    total: 23,
    unread: 9,
    lastSyncAt: iso(0.3),
    syncError: null
  }

  const accountB = {
    accountId: 2,
    provider: 'imap',
    label: 'QQ 邮箱',
    address: '2023123456@qq.com',
    folders: [{ folder: 'INBOX', total: 4, unread: 2 }],
    total: 4,
    unread: 2,
    lastSyncAt: iso(2),
    syncError: null
  }

  const mailSubjects = [
    '关于开展 2026 年春季学期“一站式”学生社区文化节系列活动申报工作的通知（第二轮）',
    '教务处：关于本科生期中教学检查安排与调课申请的补充说明',
    '[讲座] 人工智能时代的新闻生产：一位从业者的一线观察与反思',
    '图书馆闭馆通知',
    '关于做好 2026 届毕业生就业协议签订及档案转递工作的通知',
    '研究生院关于本学期学位论文开题报告的提醒（请于本周五前提交）',
    '校园网维护公告：3 月 14 日 00:00–06:00 部分区域将短时中断',
    'Recruiting: Summer Analyst 2026 - Application Deadline Extended',
    '关于举办第十七届“挑战杯”校赛的通知与材料清单',
    '宿舍热水系统检修安排',
    '社团招新 | 天文社 2026 春季纳新宣讲会邀请函',
    '校医院：流感疫苗接种预约开放',
    '关于 2026 年国家奖学金评审工作的预通知（含评审细则附件）',
    '信息化办公室：统一身份认证系统升级完成，请更新密码'
  ]

  const cats = ['需行动', '重要通知', '可选机会', '一般信息', '不确定']
  const mailItems = mailSubjects.map((subject, i) => ({
    id: 1000 + i,
    accountId: i % 3 === 0 ? 2 : 1,
    accountLabel: i % 3 === 0 ? 'QQ 邮箱' : '学校邮箱',
    folder: 'INBOX',
    subject,
    fromAddr: ['jwc@university.edu.cn', 'library@university.edu.cn', 'career@university.edu.cn', 'noreply@hr-firm.com'][
      i % 4
    ],
    toAddr: 'zhishu.demo@university.edu.cn',
    dateUtc: iso(i * 5 + 1),
    unread: i % 3 === 0,
    starred: i % 5 === 0,
    size: 12000 + i * 900,
    attachmentCount: i % 4 === 0 ? 2 : 0,
    category: cats[i % cats.length],
    analysisStatus: i % 6 === 5 ? 'failed' : 'analyzed',
    tags: i % 2 === 0 ? [{ id: 1, name: '活动通知', color: '#6D4AFF' }] : []
  }))

  const mailDetail = Object.assign({}, mailItems[0], {
    messageId: '<demo-1000@university.edu.cn>',
    cc: 'student-affairs@university.edu.cn',
    dateRaw: 'Tue, 10 Mar 2026 09:12:03 +0800',
    bodyHtml:
      '<p>各学院、各学生组织：</p><p>为进一步推进“一站式”学生社区建设，现开展 2026 年春季学期文化节系列活动申报工作。请于 <mark class="mail-ev" data-ev="0"><b>3 月 20 日 17:00</b> 前将申报表发送至指定邮箱</mark>。</p><p>申报要求：活动需覆盖不少于 200 人次，具备可复用的组织方案。</p>',
    bodyText:
      '各学院、各学生组织：\n\n为进一步推进“一站式”学生社区建设，现开展 2026 年春季学期文化节系列活动申报工作。请于 3 月 20 日 17:00 前将申报表发送至指定邮箱。\n\n申报要求：活动需覆盖不少于 200 人次，具备可复用的组织方案。',
    attachments: [
      { filename: '文化节活动申报表.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 48213 },
      { filename: '往届优秀案例汇编.pdf', contentType: 'application/pdf', size: 1823910 }
    ],
    analysis: {
      status: 'analyzed',
      category: '需行动',
      summary: '学生社区文化节活动申报，3 月 20 日截止，需提交申报表。',
      actionRequired: '填写申报表并提交',
      deadlineAt: day(6, 17),
      confidence: 0.86,
      model: 'demo-model',
      error: null,
      evidence: ['请于 3 月 20 日 17:00 前将申报表发送至指定邮箱']
    }
  })

  // ---------- 待办 / 日程 ----------

  const lists = [
    { id: 1, name: '本周要做', color: '#6D4AFF', sortOrder: 0, createdAt: iso(200), openCount: 4 },
    { id: 2, name: '活动筹备', color: '#FF5C8A', sortOrder: 1, createdAt: iso(180), openCount: 3 },
    { id: 3, name: '个人', color: '#28C99A', sortOrder: 2, createdAt: iso(120), openCount: 2 }
  ]

  const item = (id, title, extra) =>
    Object.assign(
      {
        id,
        title,
        notes: '',
        status: 'open',
        priority: 0,
        listId: 1,
        listName: '本周要做',
        listColor: '#6D4AFF',
        deadlineAt: null,
        deadlineKind: null,
        eventStartAt: null,
        eventEndAt: null,
        allDay: false,
        completedAt: null,
        sourceEmailId: null,
        createdAt: iso(id * 3)
      },
      extra
    )

  const items = [
    item(1, '提交文化节活动申报表（含预算明细与往届案例对照）', { deadlineAt: day(0, 17), priority: 3 }),
    item(2, '整理期中教学检查材料', { deadlineAt: day(-2, 12), priority: 2 }),
    item(3, '回复导师关于开题报告的修改意见', { priority: 2, listId: 3, listName: '个人', listColor: '#28C99A' }),
    item(4, '预约校医院流感疫苗', { deadlineAt: day(1, 9), priority: 1 }),
    item(5, '挑战杯校赛报名 + 找两个队友', { deadlineAt: day(4, 20), priority: 3, listId: 2, listName: '活动筹备', listColor: '#FF5C8A' }),
    item(6, '给社团纳新宣讲会订教室', { deadlineAt: day(2, 15), listId: 2, listName: '活动筹备', listColor: '#FF5C8A' }),
    item(7, '写周报：本周完成的三件事与下周计划', { deadlineAt: day(0, 22), priority: 1 }),
    item(8, '还图书馆的书', { deadlineAt: day(-1, 20), priority: 1, listId: 3, listName: '个人', listColor: '#28C99A' }),
    item(9, '和室友对一下五一出行的时间', { priority: 0, listId: null, listName: null, listColor: null }),
    item(10, '看完《编码》第 12 章', { priority: 0, listId: null, listName: null, listColor: null }),
    item(11, '社团例会（线上）', {
      eventStartAt: day(1, 19),
      eventEndAt: day(1, 21),
      allDay: false,
      listId: 2,
      listName: '活动筹备',
      listColor: '#FF5C8A'
    }),
    item(12, '已完成的事：交网费', { status: 'done', completedAt: iso(30), priority: 0 })
  ]

  // 计数从条目现算：左边清单角标和右边列表条数必须对得上，
  // 写死的数字会在截图里变成「说 4 条却列了 3 条」的假缺陷。
  const todayStart = new Date(now)
  todayStart.setHours(0, 0, 0, 0)
  const todayEnd = todayStart.getTime() + 86400 * 1000
  const openItems = items.filter((x) => x.status !== 'done')
  const dueOrEvent = (x) => {
    const at = x.deadlineAt || x.eventStartAt
    return at ? new Date(at).getTime() : null
  }

  const todoSnapshot = {
    lists: lists.map((list) => ({
      ...list,
      openCount: openItems.filter((x) => x.listId === list.id).length
    })),
    items,
    counts: {
      today: openItems.filter((x) => {
        const at = dueOrEvent(x)
        return at !== null && at < todayEnd
      }).length,
      next7: openItems.filter((x) => {
        const at = dueOrEvent(x)
        return at !== null && at >= todayStart.getTime() && at < todayStart.getTime() + 7 * 86400 * 1000
      }).length,
      inbox: openItems.filter((x) => x.listId === null).length,
      completed: items.length - openItems.length,
      open: openItems.length,
      overdue: openItems.filter((x) => {
        const at = dueOrEvent(x)
        return at !== null && at < now
      }).length,
      undated: openItems.filter((x) => x.listId === null && dueOrEvent(x) === null).length
    },
    now: new Date(now).toISOString()
  }

  // ---------- 资料 ----------

  const tag = (id, label) => ({ id, label })

  // 文件夹与标签的计数从条目里现算：写死的数字一旦和条数不一致，
  // 截图里就会出现「左边说 3 条、右边列 8 条」这种自相矛盾，容易误判成界面 bug。
  const materialSeeds = [
    ['文化节申报要点整理', '需行动', '按截止时间、材料清单、评审口径三块整理，附往届优秀案例的做法。', 'study', '学习'],
    ['开题报告修改意见（导师批注版）', '学术', '共 12 条意见：研究问题要收窄、文献综述缺近三年、方法部分要写清样本来源。', 'study', '学习'],
    ['挑战杯评分细则摘录', '竞赛', '创新性 30 分、可行性 25 分、社会价值 25 分、展示 20 分。', 'work', '工作'],
    [
      '一份很长的标题用来测试列表在极端情况下会不会把右侧时间挤掉并把标签换行到第二行甚至第三行',
      '竞赛',
      '这一段摘要也故意写长一些，看看两行截断是不是真的截断，还是一直撑到把卡片撑高。',
      'work',
      '工作'
    ],
    ['实习投递记录', '求职', '投了 6 家，2 家进面，1 家待回复。', 'work', '工作'],
    ['期中复习清单', '学术', '高数第 4-7 章、线代第 3 章、概率第 2 章。', 'uncategorized', '未分类'],
    ['社团纳新海报文案', '需行动', '标题、导语、二维码区、时间地点。', 'uncategorized', '未分类'],
    ['读书笔记：乡土中国', '阅读', '差序格局、礼治秩序、无讼。', 'uncategorized', '未分类']
  ]

  const materialItems = materialSeeds.map(([title, tagLabel, excerpt, folder, folderLabel], i) => ({
    id: 200 + i,
    title,
    excerpt,
    content: excerpt,
    sourceKey: 'manual',
    sourceLabel: ['邮件', '公众号', '手动', '日报'][i % 4],
    folder,
    folderLabel,
    parentTags: [tag('tag-' + tagLabel, tagLabel)],
    subLabels: i % 2 === 0 ? ['待办', '本周'] : ['参考'],
    createdAt: iso(i * 11),
    emailId: null
  }))

  const countBy = (rows, pick) => {
    const m = new Map()
    for (const row of rows) {
      const key = pick(row)
      m.set(key, (m.get(key) || 0) + 1)
    }
    return m
  }

  const folderCounts = countBy(materialItems, (m) => m.folder)
  const tagCounts = countBy(materialItems, (m) => m.parentTags[0].label)

  const materialsList = {
    total: materialItems.length,
    items: materialItems,
    folders: materialSeeds
      .map(([, , , folder, folderLabel]) => ({ key: folder, label: folderLabel }))
      .filter((f, i, arr) => arr.findIndex((x) => x.key === f.key) === i)
      .map((f) => ({ key: f.key, label: f.label, count: folderCounts.get(f.key) || 0 })),
    tags: [...tagCounts.entries()].map(([label, count]) => ({ id: 'tag-' + label, label, count }))
  }

  // ---------- 日报 ----------

  const dailyArticle = (id, title, topic, topicLabel, status, extra) =>
    Object.assign(
      {
        id,
        title,
        content: '',
        url: 'https://example.com/a/' + id,
        sourceId: 'src' + (id % 4),
        sourceLabel: ['36氪', '少数派', '虎嗅', '知乎热榜'][id % 4],
        score: 1000 + id * 37,
        topic,
        topicLabel,
        topicMatches: ['AI', '大模型'],
        category: '一般信息',
        status,
        userActed: false,
        itemId: null,
        itemTitle: null,
        publishedAt: iso(id * 2),
        createdAt: iso(id * 2),
        reportDateKeys: [new Date(now).toISOString().slice(0, 10)]
      },
      extra
    )

  const board = {
    dateKey: new Date(now).toISOString().slice(0, 10),
    report: {
      id: 1,
      dateKey: new Date(now).toISOString().slice(0, 10),
      title: '今天的日报',
      intro: '按你关注的话题整理，标了「需行动」的先看。',
      status: 'ready',
      articleCount: 9,
      infoId: null,
      generatedAt: iso(1),
      createdAt: iso(1),
      sources: [
        { sourceId: 'src0', sourceLabel: '36氪', count: 3 },
        { sourceId: 'src1', sourceLabel: '少数派', count: 2 }
      ]
    },
    focusTopicIds: ['ai', 'tech'],
    columns: [
      {
        topicId: 'ai',
        topicLabel: 'AI',
        kind: 'focus',
        articles: [
          dailyArticle(1, '国产大模型价格战再起：这次降价的是推理侧', 'ai', 'AI', 'keep'),
          dailyArticle(2, '一个开源智能体框架的工程实践：从 demo 到能用的距离', 'ai', 'AI', 'unverified'),
          dailyArticle(3, '教育部发布人工智能通识课教学指南', 'ai', 'AI', 'keep', { category: '重要通知' })
        ]
      },
      {
        topicId: 'tech',
        topicLabel: '科技',
        kind: 'focus',
        articles: [
          dailyArticle(4, '新一代手机芯片发布，能效比提升 40%', 'tech', '科技', 'archive'),
          dailyArticle(5, '卫星互联网开始面向普通用户试点', 'tech', '科技', 'keep')
        ]
      },
      {
        topicId: null,
        topicLabel: '发现',
        kind: 'discovery',
        articles: [
          dailyArticle(6, '为什么大学里的活动总是只有那几个人参加', null, null, 'keep'),
          dailyArticle(7, '一份关于“注意力经济”的长文，读完需要 25 分钟', null, null, 'unverified')
        ]
      },
      {
        topicId: null,
        topicLabel: '未归类',
        kind: 'unfiled',
        articles: [dailyArticle(8, '本地新闻：地铁 8 号线延长运营时间', null, null, 'keep')]
      }
    ]
  }

  const dailyList = [
    {
      id: 1,
      dateKey: board.dateKey,
      title: '今天的日报',
      intro: '按你关注的话题整理。',
      status: 'ready',
      articleCount: 8,
      infoId: null,
      generatedAt: iso(1),
      createdAt: iso(1),
      sources: []
    },
    {
      id: 2,
      dateKey: new Date(now - 86400000).toISOString().slice(0, 10),
      title: '昨天的日报',
      intro: '昨天你关注的话题里，有 3 条值得回看。',
      status: 'ready',
      articleCount: 11,
      infoId: null,
      generatedAt: iso(25),
      createdAt: iso(25),
      sources: []
    }
  ]

  // ---------- 信息面板 ----------

  const panelSources = [
    { key: 'email', label: '邮件', kind: 'email', enabled: true, pending: 23 },
    { key: 'wechat', label: '公众号', kind: 'wechat', enabled: true, pending: 6 },
    { key: 'qq', label: 'QQ 群', kind: 'im', enabled: true, pending: 3 },
    { key: 'daily', label: '日报', kind: 'daily', enabled: true, pending: 9 },
    { key: 'manual', label: '手动添加', kind: 'manual', enabled: false, pending: 0 }
  ]

  const rec = (id, title, excerpt, priority, extra) =>
    Object.assign(
      {
        id,
        batchId: 1,
        infoId: 300 + id,
        sourceKey: 'email',
        sourceLabel: '邮件',
        sourceKind: 'email',
        urgent: false,
        emailId: 1000 + id,
        title,
        excerpt,
        reason: '命中你关心的「活动通知」主题，且发件人是校内单位。',
        recommendedAction: 'todo',
        confidence: 0.78,
        score: 62,
        priority,
        receivedAt: iso(id * 4),
        topic: 'study',
        topicLabel: '学业',
        actionRequired: null,
        deadlineAt: null,
        eventStartAt: null,
        suggestedAt: null,
        createdAt: iso(id * 4)
      },
      extra
    )

  const panelOverview = {
    pendingTotal: 41,
    priorityCounts: { focus: 12, other: 29 },
    focusTotal: 12,
    nextBeforeInfoId: null,
    batchId: 1,
    mode: 'initial',
    batchTotal: 8,
    batchProcessed: 0,
    remaining: 41,
    windowDays: 3,
    sources: panelSources,
    recommendations: [
      rec(1, '文化节活动申报：3 月 20 日截止，需提交申报表与预算', '各学院、各学生组织：为进一步推进“一站式”学生社区建设……', 'focus', {
        urgent: true,
        actionRequired: '填写申报表并提交',
        deadlineAt: day(6, 17)
      }),
      rec(2, '教务处：期中教学检查安排与调课申请补充说明', '本次检查覆盖第 7–9 周，调课申请需在检查前三个工作日提交。', 'focus'),
      rec(3, '图书馆闭馆通知', '3 月 16 日全天闭馆，自助借还机暂停使用。', 'other'),
      rec(4, '一个特别长的标题，用来观察重点卡片在窄窗口下会不会把右侧的操作按钮挤出可视区域，或者让标签换行成三行', '这段摘要同样偏长，包含了一些不影响判断的背景信息，用来测试两行截断。', 'focus', {
        sourceKey: 'wechat',
        sourceLabel: '公众号',
        sourceKind: 'wechat',
        topic: '',
        topicLabel: ''
      }),
      rec(5, '社团招新宣讲会邀请函', '时间：3 月 18 日 19:00，地点：三教 302。', 'other', {
        sourceKey: 'qq',
        sourceLabel: 'QQ 群',
        sourceKind: 'im',
        topic: '',
        topicLabel: ''
      }),
      rec(6, '关于 2026 年国家奖学金评审工作的预通知', '含评审细则附件，请提前准备材料。', 'focus', { urgent: true, deadlineAt: day(9, 17) }),
      rec(7, '实习机会：Summer Analyst 2026 申请延期至 3 月底', '面向 2027 届毕业生，专业不限。', 'other', {
        recommendedAction: 'material'
      }),
      rec(8, '宿舍热水系统检修安排', '3 月 15 日 8:00–12:00 停止供应热水。', 'other')
    ],
    aiConfigured: true,
    aiMessage: '',
    learning: [],
    keywordProfile: [
      { keyword: '活动申报', weight: 8, source: 'email' },
      { keyword: '截止', weight: 6, source: 'email' },
      { keyword: '奖学金', weight: 5, source: 'email' }
    ],
    concerns: { study: 8, career: 6, life: 4, activity: 7, health: 3, tech: 5, finance: 2, social: 3 }
  }

  window.__FIXTURES__ = {
    accountsList: [accountA, accountB],
    mailAccounts: [accountA, accountB],
    mailFolders: [accountA, accountB],
    mailList: { total: mailItems.length, items: mailItems },
    mailGet: mailDetail,
    mailDetail: mailDetail,
    todoSnapshot,
    materialsList,
    dailyBoard: board,
    dailyList,
    dailyReportsList: { total: dailyList.length, items: dailyList },
    panelOverview,
    panelSources,
    panelKeywordProfile: panelOverview.keywordProfile,
    inboxSources: panelSources
  }
})()
