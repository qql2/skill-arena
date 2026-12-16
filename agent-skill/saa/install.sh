#!/usr/bin/env bash
# ============================================================================
# install.sh — 把 Skill Arena 的 AI 通道装进任意 agent 工作区
#
#   bash agent-skill/saa/install.sh [目标目录]
#   npm run agent:install
#
# 做三件事（幂等，可反复跑）：
#   1. 复制 skill 目录到 <目标>/skills/saa/（工具脚本 + SKILL.md + references）
#   2. 在 <目标>/AGENTS.md 追加一行触发指引（已有就不重复加）
#   3. 跑一次只读自检，报告密钥是否到位
#
# 不碰凭证：密钥仍然走环境变量 / cred 凭证中心 / ~/.saa/key。
# ============================================================================
set -euo pipefail

SELF_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:-$PWD}"
CHECK="true"
[ "${2:-}" = "--no-check" ] && CHECK="false"

VERSION="2.0.0"
MARK_BEGIN="<!-- skill-arena-saa:begin -->"
MARK_END="<!-- skill-arena-saa:end -->"

say() { printf '%s\n' "$*"; }
die() { printf '❌ %s\n' "$*" >&2; exit 1; }

[ -d "$TARGET" ] || die "目标目录不存在：$TARGET"
DEST="$TARGET/skills/saa"

say "Skill Arena · AI 通道安装"
say "  来源 : $SELF_DIR"
say "  目标 : $DEST"

mkdir -p "$DEST"
# 只搬运行时需要的文件：脚本、手册、参考资料（不带走仓库里的任何密钥）
rm -rf "$DEST/scripts"
mkdir -p "$DEST/scripts"
cp -R "$SELF_DIR/scripts/." "$DEST/scripts/"
cp "$SELF_DIR/SKILL.md" "$DEST/SKILL.md"
[ -d "$SELF_DIR/references" ] && mkdir -p "$DEST/references" && cp -R "$SELF_DIR/references/." "$DEST/references/"
chmod +x "$DEST/scripts/saa" "$DEST/scripts/saa.sh" 2>/dev/null || true
chmod +x "$DEST/scripts/saa.mjs" 2>/dev/null || true
printf '%s\n' "$VERSION" > "$DEST/VERSION"

say "  ✓ 文件已就位（$(basename "$DEST")/scripts/saa 是唯一入口）"

# ---------------------------------------------------------------- AGENTS.md
AGENTS="$TARGET/AGENTS.md"
touch "$AGENTS"
if grep -qF "$MARK_BEGIN" "$AGENTS"; then
  say "  · AGENTS.md 已有指引，跳过"
else
  {
    printf '\n%s\n' "$MARK_BEGIN"
    printf '## Skill Arena 竞技场（AI 通道）\n\n'
    printf '操作 Skill Arena（查技巧 / 建知识库 / 抽对战 / 记分 / 看积分榜）时，\n'
    printf '先读 `skills/saa/SKILL.md`，再用 `bash skills/saa/scripts/saa <命令>`。\n'
    printf '只读自检：`bash skills/saa/scripts/saa check --deep`（返回 `"ok":true` 即可用）。\n'
    printf '%s\n' "$MARK_END"
  } >> "$AGENTS"
  say "  ✓ AGENTS.md 已追加指引"
fi

# ---------------------------------------------------------------- 自检
if [ "$CHECK" = "true" ]; then
  say ""
  if command -v node >/dev/null 2>&1 && node -e 'const [m]=process.versions.node.split(".").map(Number);process.exit(m>=18?0:1)' 2>/dev/null; then
    say "自检（Node 引擎，只读）："
  else
    say "自检（bash 引擎，只读）："
  fi
  if bash "$DEST/scripts/saa" check >/tmp/saa-install-check.json 2>/tmp/saa-install-check.err; then
    say "  ✓ 连通正常：$(node -e 'const d=require("/tmp/saa-install-check.json");console.log(`域 ${d.domain} · 密钥角色 ${d.key.role} · ${d.checks.length} 项检查`)' 2>/dev/null || echo 'ok')"
  else
    say "  ! 自检未通过（文件已装好，补上密钥即可用）："
    sed 's/^/    /' /tmp/saa-install-check.err | head -12
  fi
  rm -f /tmp/saa-install-check.json /tmp/saa-install-check.err
fi

say ""
say "完成。下一步："
say "  1) 密钥：export SAA_KEY=<service_role>  或  ~/.local/bin/cred init --name skill-arena.service_role --value-stdin"
say "  2) 验证：bash skills/saa/scripts/saa check --deep"
say "  3) 开用：bash skills/saa/scripts/saa pair --domain demo --tag tag_a,tag_b"
