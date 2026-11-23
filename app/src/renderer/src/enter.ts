import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/**
 * 回车提交，但中文输入法选字的那一下回车不算。
 *
 * 用拼音打字时，输入框里还挂着候选词，用户按回车是在「选字」，不是「提交」。
 * 这时候如果直接提交，会拿半截拼音去搜索、去建一条叫「jiaoyi」的待办，
 * 或者把会话名改成拼音。浏览器对这两件事给了不同的信号，都要看：
 *
 *   - `nativeEvent.isComposing`：Chrome/Edge 在组合期间为 true
 *   - `keyCode === 229`：旧实现只给这个，Safari/部分输入法仍然这么报
 *
 * 注意不能用 `keydown` 里的 `compositionend` 事件顺序来解决：
 * 有些输入法先发 compositionend 再发 keydown，那时 isComposing 已经是 false 了，
 * 所以要靠 229 兜底。
 */
export function enterAction(action: () => void) {
  return (event: ReactKeyboardEvent<HTMLElement>): void => {
    const native = event.nativeEvent as KeyboardEvent & { isComposing?: boolean }
    if (native.isComposing || event.keyCode === 229) return
    action()
  }
}
