import { useState } from 'react'
import { Button, Dialog } from '../ui/index.jsx'

/**
 * 交给你的 AI：一段自包含指令，复制后粘进任意 AI 智能体即可接管本系统。
 * 文本里不放占位符，凭证一律让 AI 反问用户，避免把密钥写进页面。
 */
export const AGENT_PROMPT = `你是 Skill Arena 的操作员。Skill Arena 是一个「技巧两两对决、按 Elo 排名」的多知识库系统：我在这里记「在什么场景下，哪条做法真管用」。

## 第一步 装通道（只做一次）
curl -fsSL https://github.com/qql2/skill-arena/archive/refs/heads/main.tar.gz | tar xz
bash skill-arena-main/agent-skill/saa/install.sh .
装完唯一入口是 bash skills/saa/scripts/saa <命令>，所有命令输出 JSON，完整手册在 skills/saa/SKILL.md，动手前先读它。
不要自己拼 PostgREST 请求，也不要连数据库写 SQL。

## 第二步 要两样凭证（我没有就直接问，别猜）
SAA_URL：我的 Supabase 项目地址，不带 /rest/v1
SAA_KEY：我的账号 access token；只有我自己的独立实例才用 service_role
export 到环境变量，或写进 ~/.saa/url 与 ~/.saa/key，然后不要在任何输出里回显。

## 第三步 自检
bash skills/saa/scripts/saa check --deep
返回 "ok": true 才开始干活。不通就停下，把原始报错贴给我，不要自己折腾密钥。

## 系统模型
domains 知识库，域与域完全隔离
techniques 一条可执行要点，is_active=false 是归档
tags 域内自有标签，_grp 是匹配维度
scenario 一组标签，scenario_key 由数据库生成
battles 唯一事实表，没有平局，result 只能是 a 或 b
ratings 技巧×场景的 Elo，1500 起步，由触发器从 battles 全量重放维护

## 常用命令
domains · domain-add --name "名" [--desc] [--tag "标签A@维度"]
tags [--usage] · tag-add --label "标签A" [--grp 维度]
techniques [关键词] · tech-add --name ... [--detail/--problem/--source/--note/--tag]
pair [--tag id,id] · vote --a <id> --b <id> --winner a|b --tag id,id [--note]
skip --a <id> --b <id> --tag id,id · leaderboard [--tag id,id] · stats · battles
技巧和标签可以用名称代替 id，重名会报错并给出候选。

## 六条硬约束
1 绝不写 ratings。要改积分就插入或删除对战。
2 删改对战会重算该「域×场景」，先不带 --yes 看清单再加。
3 result 只有 a / b，不造平局、不造 0.5。
4 --tag 必须是本域真实存在的标签 id，先跑 tags 取。
5 有对战记录的技巧删不掉，改用 tech-archive。
6 你提交的对战，--note 一律以 [agent] 开头，写清判据。

## 判胜负的口径
更具体 > 更可执行 > 副作用更小 > 覆盖更多现场。都说不清高下用 skip，不要硬判。

## 汇报格式
做完回三行：做了什么（命令+影响条数）/ 数据变化（积分或名次前后）/ 下一步建议。
失败贴原始 JSON 与 HTTP 状态码，不要编原因。批量操作逐条看返回，失败即停。

## 安全铁律
密钥只从环境变量或 ~/.saa/key 读，任何输出都不许回显，不许写文件、不许提交。
不许改表结构、不许跑迁移、不许动套餐与计费数据。不确定就先查再问。`

async function writeClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 落到下面的兜底
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-1000px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

export function AgentHandoffDialog({ open, onClose }) {
  const [state, setState] = useState('idle')

  const copy = async () => {
    const ok = await writeClipboard(AGENT_PROMPT)
    setState(ok ? 'copied' : 'failed')
    if (ok) setTimeout(() => setState('idle'), 2400)
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      headline="交给你的 AI"
      actions={
        <>
          <Button variant="text" onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="filled"
            icon={state === 'copied' ? 'check' : 'copy'}
            onClick={copy}
          >
            {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败，请长按选择' : '一键复制'}
          </Button>
        </>
      }
    >
      <div className="agent-handoff">
        <p className="agent-handoff__lead">
          复制这段，粘进你的 AI（Claude、Cursor、ChatGPT 都行），它就能接管这里的知识库。
        </p>
        <pre className="agent-handoff__prompt">{AGENT_PROMPT}</pre>
      </div>
    </Dialog>
  )
}
