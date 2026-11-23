/**
 * 对照检查：preload 暴露的 IPC 通道 与 主进程注册的 handler 是否一一对应。
 *
 * 两边对不上是运行期才炸的坑，而且只在那一个按钮被点下去时才炸：
 * 多注册一个只是死代码，少注册一个就是 "No handler registered for ..."。
 *
 * 用法：node tests/preview/check-ipc.cjs
 */
const fs = require('node:fs')
const path = require('node:path')

const APP = path.resolve(__dirname, '../..')
const read = (p) => fs.readFileSync(path.join(APP, p), 'utf8')

// 1. 收集所有 *IPC 常量表：name -> channel
const tables = {}
for (const file of fs.readdirSync(path.join(APP, 'src/shared'))) {
  if (!file.endsWith('.ts')) continue
  const src = read('src/shared/' + file)
  const re = /export const (\w*IPC\w*) = \{([\s\S]*?)\n\}/g
  let m
  while ((m = re.exec(src))) {
    const body = m[2]
    const map = {}
    const entry = /(\w+):\s*'([^']+)'/g
    let e
    while ((e = entry.exec(body))) map[e[1]] = e[2]
    tables[m[1]] = map
  }
}

const resolve = (expr) => {
  const m = expr.trim().match(/^(\w+)\.(\w+)$/)
  if (!m) {
    const lit = expr.trim().match(/^'([^']+)'$/)
    return lit ? lit[1] : null
  }
  return tables[m[1]] ? tables[m[1]][m[2]] : null
}

// 2. 主进程注册的 handler / on
const handled = new Set()
for (const file of fs.readdirSync(path.join(APP, 'src/main/ipc'))) {
  const src = read('src/main/ipc/' + file)
  const re = /ipcMain\.(?:handle|on)\(\s*([\w.]+|'[^']+')/g
  let m
  while ((m = re.exec(src))) {
    const ch = resolve(m[1])
    if (ch) handled.add(ch)
    else if (m[1] === 'channel') continue // 循环注册，下面整表补
    else console.log('  ! 无法解析的通道表达式:', file, m[1])
  }
  // 表驱动注册：for (const [name, channel] of Object.entries(XXX_IPC)) ipcMain.handle(channel, ...)
  if (/ipcMain\.handle\(\s*channel/.test(src)) {
    const loop = /Object\.entries\(\s*(\w*IPC\w*)\s*\)/g
    let l
    while ((l = loop.exec(src))) {
      const table = tables[l[1]]
      if (table) Object.values(table).forEach((c) => handled.add(c))
    }
  }
}

// 3. preload 暴露的通道
const exposed = new Set()
for (const file of fs.readdirSync(path.join(APP, 'src/preload'))) {
  if (!file.endsWith('.ts')) continue
  const src = read('src/preload/' + file)
  // 表驱动：Object.entries(XXX_IPC).map(...) 把整张表都挂上去了
  const whole = /Object\.entries\(\s*(\w*IPC\w*)\s*\)/g
  let w
  while ((w = whole.exec(src))) {
    const table = tables[w[1]]
    if (table) Object.values(table).forEach((c) => exposed.add(c))
  }
  // 逐项引用：IPC.xxx / BENCH_IPC.xxx
  const ref = /\b(\w*IPC\w*)\.(\w+)\b/g
  let m
  while ((m = ref.exec(src))) {
    const ch = tables[m[1]] && tables[m[1]][m[2]]
    if (ch) exposed.add(ch)
  }
}

const missing = [...exposed].filter((c) => !handled.has(c))
const unused = [...handled].filter((c) => !exposed.has(c))

console.log('通道表:', Object.keys(tables).join(', '))
console.log('preload 暴露:', exposed.size, ' 主进程注册:', handled.size)
console.log('\n有暴露、没注册（点了会报错）:', missing.length)
missing.forEach((c) => console.log('  -', c))
console.log('\n有注册、没暴露（死代码，可能是主动推送）:', unused.length)
unused.forEach((c) => console.log('  -', c))
