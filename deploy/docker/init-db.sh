#!/bin/sh
# 一次性初始化：把一个空的 PostgreSQL 建成可用的 Skill Arena 库
# 顺序：兼容桩 → schema → 全部迁移 → 单用户放行
set -eu

PSQL="psql -v ON_ERROR_STOP=1 -q"

echo "→ 兼容桩"
$PSQL -f /stub.sql

echo "→ schema.sql"
$PSQL -f /db/schema.sql

echo "→ migrations"
for f in /db/migrations/*.sql; do
  echo "   $(basename "$f")"
  $PSQL -f "$f"
done

echo "→ security-postgrest.sql（单用户放行）"
$PSQL -f /db/security-postgrest.sql

echo "✓ 初始化完成。单用户模式：未开登录，任何能访问 /rest 的人都能读写，别把端口暴露到公网。"
