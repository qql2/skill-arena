import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import { installKeyboardAvoidance } from './lib/keyboard.js'
import { applyAppearance, readAppearance, watchSystemTheme } from './lib/appearance.js'
import './styles/tokens.css'
import './styles/base.css'
import './styles/md3-extras.css'
import './styles/appearance.css'
import './styles/landing.css'
// 动效层放最后：要覆盖 tokens.css 里的 motion 时长
import './styles/motion.css'
import './ui/index.jsx'

// 首帧前先把用户选过的色板挂上，避免先看到默认橙再跳色
applyAppearance(readAppearance(), { persist: false })
watchSystemTheme()

installKeyboardAvoidance()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
