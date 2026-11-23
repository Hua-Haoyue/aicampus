import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { Button, Typography } from 'antd'

/**
 * 一个板块崩了，不应该拖上整个窗口。
 *
 * 之前的状况：渲染层没有任何错误边界，任何一次 render 抛异常都会被 React
 * 直接冒到 root，整棵树卸载 —— 用户看到的就是一片空白（连侧栏都没了），
 * 除了重启没有别的出路。实际触发过的例子：某种数据形状不符合预期、
 * `undefined.reduce`、某个第三方组件在边界条件下抛错。
 *
 * 现在的策略：
 *   - 每个板块各自包一层，崩的只是这一块，侧栏和别的板块照常可用；
 *   - 外壳再包一层兜底，万一导航本身崩了，至少留一个「重新加载」；
 *   - 切走再回来会自动重试（resetKey 变化即清空错误态）；
 *   - 崩溃详情留在 localStorage，用户能一键复制出来，不用靠回忆描述现象。
 */

const CRASH_KEY = 'zhishu.crashLog'
const CRASH_KEEP = 5

interface CrashRecord {
  at: string
  where: string
  message: string
  stack: string
  componentStack: string
}

function remember(record: CrashRecord): void {
  try {
    const raw = localStorage.getItem(CRASH_KEY)
    const list: CrashRecord[] = raw ? (JSON.parse(raw) as CrashRecord[]) : []
    list.unshift(record)
    localStorage.setItem(CRASH_KEY, JSON.stringify(list.slice(0, CRASH_KEEP)))
  } catch {
    /* localStorage 写不进去也不能让崩溃处理本身变成新的崩溃 */
  }
}

/** 出错时给用户看的短句。完整栈太吓人，折在「详情」里。 */
function shortReason(error: Error): string {
  const text = String(error?.message ?? error ?? '').trim()
  if (!text) return '没有拿到具体原因'
  if (/is not a function/.test(text)) return '数据格式和预期不一致（调用了不存在的方法）'
  if (/undefined|null/i.test(text) && /reading|of /.test(text)) return '有一项数据是空的，界面还在读它'
  if (/Cannot read propert/.test(text)) return '有一项数据是空的，界面还在读它'
  if (/Maximum update depth/.test(text)) return '界面陷入了反复刷新'
  return text.length > 120 ? text.slice(0, 120) + '…' : text
}

export interface ErrorBoundaryProps {
  children: ReactNode
  /** 出错标题里的位置名，例如「邮件」「面板 · 兴趣流」。 */
  label?: string
  /** 变化时清空错误态；传路由 pathname 即可实现「切走再回来重试」。 */
  resetKey?: unknown
  /** 外壳兜底模式：整页高度居中、带「重新加载」。 */
  full?: boolean
}

interface ErrorBoundaryState {
  error: Error | null
  componentStack: string
  copied: boolean
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, componentStack: '', copied: false }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const where = this.props.label ?? '未知位置'
    // 控制台留着，方便开发时直接看；打包后用户看不到，但详情可复制
    console.error(`[知枢] ${where} 渲染出错`, error, info.componentStack)
    this.setState({ componentStack: info.componentStack ?? '' })
    remember({
      at: new Date().toISOString(),
      where,
      message: String(error?.message ?? error ?? ''),
      stack: String(error?.stack ?? ''),
      componentStack: String(info.componentStack ?? '')
    })
  }

  componentDidUpdate(previous: ErrorBoundaryProps): void {
    if (this.state.error && previous.resetKey !== this.props.resetKey) {
      this.setState({ error: null, componentStack: '', copied: false })
    }
  }

  private readonly retry = (): void => {
    this.setState({ error: null, componentStack: '', copied: false })
  }

  private readonly reload = (): void => {
    window.location.reload()
  }

  private readonly copy = (): void => {
    const { error, componentStack } = this.state
    const text = [
      `位置：${this.props.label ?? '未知'}`,
      `时间：${new Date().toLocaleString('zh-CN')}`,
      `错误：${String(error?.message ?? error ?? '')}`,
      '',
      String(error?.stack ?? ''),
      '',
      '组件栈：',
      componentStack
    ].join('\n')
    void navigator.clipboard?.writeText(text).then(
      () => this.setState({ copied: true }),
      () => this.setState({ copied: false })
    )
  }

  render(): ReactNode {
    const { error, copied } = this.state
    if (!error) return this.props.children

    const { label, full } = this.props
    return (
      <div className={full ? 'crash-panel crash-panel-full' : 'crash-panel'} role="alert">
        <div className="crash-card">
          <div className="crash-overline">{label ? `${label} · 出了点问题` : '出了点问题'}</div>
          <div className="crash-title">这一块没能显示出来</div>
          <div className="crash-reason">{shortReason(error)}</div>
          <Typography.Paragraph type="secondary" className="crash-hint">
            别的地方还能用。可以点「再试一次」，或者切到别的板块再切回来 —— 那也会重新加载。
          </Typography.Paragraph>
          <div className="crash-actions">
            <Button type="primary" onClick={this.retry}>再试一次</Button>
            {full && <Button onClick={this.reload}>重新加载窗口</Button>}
            <Button type="text" onClick={this.copy}>{copied ? '已复制' : '复制错误详情'}</Button>
          </div>
        </div>
      </div>
    )
  }
}
