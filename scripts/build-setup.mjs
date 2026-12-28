#!/usr/bin/env node
/**
 * 把「建表 + 内置标签 + RLS 策略」拼成两个一键文件，方便在 Supabase SQL Editor
 * 里一次粘贴执行（不用来回切三个文件）：
 *
 *   db/setup-supabase.sql       匿名放行版：能拿到 anon key 就能读写（个人自用、网址不外传）
 *   db/setup-supabase-auth.sql  登录版：必须登录（且邮箱在白名单里）才能读写 ← 推荐
 *
 *   npm run build:setup
 *
 * 注意：这两个文件都是自动生成的，不要直接改 —— 改源文件后重新生成。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const TARGETS = [
  {
    out: 'db/setup-supabase-auth.sql',
    title: 'TTarena · Supabase 一键初始化（登录版）',
    note: '启用登录墙：匿名请求一行都读不到，必须带上登录后的 JWT。\n' +
      '-- 执行前先去 Supabase 控制台：\n' +
      '--   · Authentication → Sign In / Up → 关掉 "Allow new users to sign up"\n' +
      '--   · Authentication → Users → Add user 建你自己的账号（勾 Auto Confirm）\n' +
      '-- 执行后记得把下面 app_allowed_email() 里的邮箱改成你自己的（文件里有标记）。',
    parts: ['db/schema.sql', 'db/seed-tags.sql', 'db/security-supabase-auth.sql'],
  },
]

function banner({ title, note, parts }) {
  return `-- ============================================================================
-- ${title}（自动生成，请勿直接修改本文件）
-- ============================================================================
-- 生成方式：npm run build:setup
-- 内容 = ${parts.join(' + ')}
--
-- 用法：Supabase 控制台 → SQL Editor → New query → 全选粘贴 → Run
-- 想装示例数据再单独跑一次 db/seed-demo.sql。
--
-- ${note}
-- ============================================================================
`
}

for (const target of TARGETS) {
  const body = target.parts
    .map((file) => {
      const sql = readFileSync(resolve(root, file), 'utf8')
      return `\n\n-- ############ 以下来自 ${file} ############\n\n${sql}`
    })
    .join('')

  writeFileSync(resolve(root, target.out), banner(target) + body)
  console.log(`已生成 ${target.out}（${target.parts.join(' + ')}）`)
}
