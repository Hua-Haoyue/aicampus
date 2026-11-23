/**
 * 把异常转成能直接给用户看的一句话。
 *
 * 主进程抛出来的错误到了渲染层会多一层壳：
 *   Error: Error invoking remote method 'bench:stats': Error: 数据库被占用
 * 这层壳对用户没有意义，原样弹出来只会让人以为软件坏了。
 * 四个页面各写一份的时候，邮件页那份忘了剥壳——所以收在一处。
 */
export function errText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
    .replace(/^Error:\s*/, '')
    .trim()
}
