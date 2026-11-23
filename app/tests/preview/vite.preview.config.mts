import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 只跑渲染层的预览配置（不启动 Electron）。
 *
 * 用途：让 Playwright 直接在浏览器里打开界面、截图、抓控制台报错，
 * 不必每次开 Electron 窗口。`window.api` 由注入脚本 mock，见 api-mock.js。
 *
 * 启动：npx vite --config tests/preview/vite.preview.config.mts
 */
const here = dirname(fileURLToPath(import.meta.url))
const appRoot = resolve(here, '../..')

export default defineConfig({
  root: resolve(appRoot, 'src/renderer'),
  resolve: {
    alias: {
      '@renderer': resolve(appRoot, 'src/renderer/src'),
      '@shared': resolve(appRoot, 'src/shared')
    }
  },
  plugins: [react()],
  server: {
    port: 5199,
    strictPort: true,
    fs: { allow: [appRoot] }
  }
})
