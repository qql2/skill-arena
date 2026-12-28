import { execSync } from 'node:child_process'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import eslint from 'vite-plugin-eslint'

// 构建版本号：每次 vite build 自动变化（UTC+8 时间到秒 + 当前 git 短哈希），
// 经 define 注入为全局常量 __BUILD_VERSION__，页面上以 fixed 水印徽标展示，
// 用于核验「线上是否真的部署了新构建」。
function buildVersion() {
  const d = new Date()
  // 统一按 UTC+8 命名，避免构建机时区不同导致版本号含义漂移
  const p = new Date(d.getTime() + (480 + d.getTimezoneOffset()) * 60000)
  const t = p.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  let sha = 'nogit'
  try {
    sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch { /* 非 git 环境降级 */ }
  return `${t}-${sha}`
}

export default defineConfig({
  // 相对路径：构建产物放 Cloudflare Pages 根目录、子目录、对象存储都能直接用
  base: './',
  define: {
    __BUILD_VERSION__: JSON.stringify(buildVersion()),
  },
  plugins: [react(), eslint({ include: ['src/**/*.{js,jsx}'] })],
  server: {
    port: 5173,
    host: '0.0.0.0',
    // 本地/局域网调试需要固定 origin 时用环境变量给，别把个人机器写死进仓库
    origin: process.env.VITE_DEV_ORIGIN || 'http://localhost:5173',
  },
build: { outDir: 'dist', sourcemap: false, target: 'es2020' },
})