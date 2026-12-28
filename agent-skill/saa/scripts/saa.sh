#!/usr/bin/env bash
# ============================================================================
# saa.sh — Skill Arena 通用技巧竞技场 · Agent CLI（bash 兜底版）
#
# 与 scripts/saa.mjs 同一套命令、同一套语义：
#   抽签 = 网页同一套「匹配度排序 + 轮转 + 组合避让（N/(N+1) 软降权）」
#   记分 = 只写 battles，积分由数据库触发器重放
#   避让 = 只写 pair_flags，不碰积分
#
# 什么时候用：没有 Node ≥ 18 的机器。有 Node 时入口 scripts/saa 自动走 saa.mjs。
# 依赖：bash 4+、curl、jq（中文名生成 id 需要 md5sum 或 md5）
#
# 配置：
#   SAA_URL       必填，如 https://<你的项目>.supabase.co（也可写进 ~/.saa/url 长期保存）
#   SAA_KEY       角色密钥（service_role）。缺省按 cred → ~/.saa/key → ./.saa-key 找
#   SAA_ANON_KEY  网关 apikey（可选，缺省同 SAA_KEY）
#   SAA_DOMAIN    默认知识库
# 安全：密钥不落仓、不回显；写命令先校验 JWT 里的 role。
# 用法：bash saa.sh <命令> [参数]；命令清单见 bash saa.sh help
# ============================================================================
set -euo pipefail

if [ -z "${SAA_URL:-}" ] && [ -f "$HOME/.saa/url" ]; then
  SAA_URL="$(tr -d '\r\n' < "$HOME/.saa/url")"
fi
if [ -z "${SAA_URL:-}" ]; then
  echo '缺少数据库地址：export SAA_URL=https://<你的项目>.supabase.co，或写进 ~/.saa/url' >&2
  exit 2
fi
case "$SAA_URL" in
  */rest/v1) ;;
  http*) SAA_URL="${SAA_URL%/}/rest/v1" ;;
esac
PROJECT_URL="${SAA_URL%/rest/v1}"
STORAGE_URL="${SAA_STORAGE_URL:-$PROJECT_URL/storage/v1}"
IMAGE_BUCKET="skill-arena"
IMAGE_MAX_BYTES=5242880
SAA_KEY_CRED="${SAA_KEY_CRED:-skill-arena.service_role}"
SAA_CRED_BIN="${SAA_CRED_BIN:-$HOME/.local/bin/cred}"
STATE_FILE="${SAA_STATE:-${SAA_STATE_DIR:-$HOME/.saa}/state.json}"
ANON_FILE="$HOME/.saa/anon"
REFRESH_FILE="${SAA_REFRESH_FILE:-$HOME/.saa/refresh}"

die() { echo "❌ $*" >&2; exit 1; }
note() { echo "⚠️  $*" >&2; }
need_jq() { command -v jq >/dev/null 2>&1 || die "需要 jq（apt/brew install jq）"; }

hash8() {
  if command -v md5sum >/dev/null 2>&1; then printf '%s' "$1" | md5sum | cut -c1-8
  else printf '%s' "$1" | md5 -q | cut -c1-8; fi
}

slugify() { # $1=名称 $2=前缀
  local lowered
  lowered=$(printf '%s' "$1" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_' '_' | sed 's/^_*//;s/_*$//;s/__*/_/g')
  case "$lowered" in
    [a-z]*[a-z0-9_]*) printf '%s' "$lowered" ;;
    *) printf '%s%s' "${2:-t_}" "$(hash8 "$1")" ;;
  esac
}

b64url_decode() {
  local s="$1"
  s="${s//-/+}"; s="${s//_//}"
  case $(( ${#s} % 4 )) in 2) s="$s==" ;; 3) s="$s=" ;; esac
  printf '%s' "$s" | base64 -d 2>/dev/null || true
}

role_of_key() {
  case "$1" in
    sb_secret_*) echo "secret-key"; return ;;
    sb_publishable_*) echo "publishable-key"; return ;;
  esac
  local seg
  seg=$(printf '%s' "$1" | cut -d. -f2)
  [ -n "$seg" ] || { echo unknown; return; }
  b64url_decode "$seg" | jq -r '.role // "unknown"' 2>/dev/null || echo unknown
}

# ---------------------------------------------------------------- 凭证
KEY_SOURCE=""; KEY_ROLE=""; APIKEY=""; ANON_SOURCE=""
load_key() {
  if [ -z "${SAA_KEY:-}" ] && [ -x "$SAA_CRED_BIN" ] && [ -n "$SAA_KEY_CRED" ]; then
    local from_cred
    from_cred=$("$SAA_CRED_BIN" get "$SAA_KEY_CRED" 2>/dev/null || true)
    if [ -n "$from_cred" ]; then SAA_KEY="$from_cred"; KEY_SOURCE="cred:$SAA_KEY_CRED"; fi
  fi
  if [ -z "${SAA_KEY:-}" ]; then
    local self dir f
    self="${BASH_SOURCE[0]}"
    while [ -L "$self" ]; do self="$(readlink "$self")"; done
    dir="$(cd -P "$(dirname "$self")" && pwd)"
    for f in "$HOME/.saa/key" "$PWD/.saa-key" "$dir/../.saa-key"; do
      if [ -f "$f" ]; then SAA_KEY="$(tr -d ' \n\r' < "$f")"; KEY_SOURCE="$f"; break; fi
    done
  fi
  [ -n "${SAA_KEY:-}" ] || die "缺少 SAA_KEY（service_role）。任选一种：
  1) export SAA_KEY=<service_role key>
  2) $SAA_CRED_BIN init --name $SAA_KEY_CRED --value-stdin <<< \"<key>\"
  3) mkdir -p ~/.saa && echo \"<key>\" > ~/.saa/key && chmod 600 ~/.saa/key
  密钥位置：Supabase Dashboard → Project Settings → API → service_role"
  [ -n "$KEY_SOURCE" ] || KEY_SOURCE="env:SAA_KEY"
  KEY_ROLE="$(role_of_key "$SAA_KEY")"
  if [ -z "${SAA_ANON_KEY:-}" ] && [ -f "$ANON_FILE" ]; then
    SAA_ANON_KEY="$(tr -d ' \n\r' < "$ANON_FILE")"
    ANON_SOURCE="$ANON_FILE"
  fi
  if [ -n "${SAA_ANON_KEY:-}" ]; then
    APIKEY="$SAA_ANON_KEY"
    [ -n "$ANON_SOURCE" ] || ANON_SOURCE="env:SAA_ANON_KEY"
  else
    APIKEY="$SAA_KEY"
    ANON_SOURCE="same-as-key"
  fi
}

require_write_role() {
  # authenticated = 登录用户，写权限由 RLS 按工作区判定（能建自己的库），不该在客户端一刀切拦掉
  case "$KEY_ROLE" in
    service_role|secret-key|authenticated) return ;;
  esac
  if [ "${SAA_ALLOW_ANON_WRITE:-}" = "1" ]; then
    note "当前密钥角色是 $KEY_ROLE，按 SAA_ALLOW_ANON_WRITE 继续（很可能被 RLS 拒绝）"; return
  fi
  die "当前密钥角色是 $KEY_ROLE，不是可写身份 —— 写操作不会生效（来源：$KEY_SOURCE）
anon / publishable 密钥不代表任何用户，写不进库。
解决：自己一个人的实例用 service_role；共享实例用你自己的账号 access token（登录后自动开通工作区，可正常建库）。"
}

# ---------------------------------------------------------------- 凭证自动续期
write_secret_file() { # stdin → 文件（目录 700，文件 600）
  local path="$1"
  mkdir -p "$(dirname "$path")"
  chmod 700 "$(dirname "$path")" 2>/dev/null || true
  cat > "$path"
  chmod 600 "$path" 2>/dev/null || true
}

token_exp_of() {
  local seg exp
  seg=$(printf '%s' "$1" | cut -d. -f2)
  [ -n "$seg" ] || return 0
  exp=$(b64url_decode "$seg" | jq -r '.exp // empty' 2>/dev/null || true)
  printf '%s' "${exp:-}"
}

# 只续 authenticated 用户会话；绝不碰 service_role / secret-key 等实例密钥
can_auto_refresh() {
  [ "$KEY_ROLE" = "authenticated" ] || return 1
  [ -f "$REFRESH_FILE" ] || return 1
  [ -n "${APIKEY:-}" ] || return 1
  [ "${ANON_SOURCE:-}" != "same-as-key" ] || return 1
  return 0
}

refresh_access_token() {
  can_auto_refresh || return 1
  local refresh latest body tmp rc at rt
  refresh=$(tr -d ' \n\r' < "$REFRESH_FILE" 2>/dev/null || true)
  [ -n "$refresh" ] || return 1
  tmp="$(mktemp)"
  body=$(jq -cn --arg r "$refresh" '{refresh_token:$r}')
  rc=$(curl -sS -o "$tmp" -w '%{http_code}' -X POST "$PROJECT_URL/auth/v1/token?grant_type=refresh_token" \
    -H "apikey: $APIKEY" -H "Content-Type: application/json" --data "$body" 2>/dev/null || echo 000)
  if [ "$rc" != "200" ]; then
    # 并发刷新：另一个进程可能已把 refresh token 轮换掉，读最新值再试一次
    latest=$(tr -d ' \n\r' < "$REFRESH_FILE" 2>/dev/null || true)
    if [ -n "$latest" ] && [ "$latest" != "$refresh" ]; then
      body=$(jq -cn --arg r "$latest" '{refresh_token:$r}')
      rc=$(curl -sS -o "$tmp" -w '%{http_code}' -X POST "$PROJECT_URL/auth/v1/token?grant_type=refresh_token" \
        -H "apikey: $APIKEY" -H "Content-Type: application/json" --data "$body" 2>/dev/null || echo 000)
    fi
  fi
  at=""; rt=""
  if [ "$rc" = "200" ]; then
    at=$(jq -r '.access_token // empty' "$tmp" 2>/dev/null || true)
    rt=$(jq -r '.refresh_token // empty' "$tmp" 2>/dev/null || true)
  fi
  rm -f "$tmp"
  [ -n "$at" ] && [ -n "$rt" ] || return 1
  SAA_KEY="$at"
  KEY_ROLE="$(role_of_key "$at")"
  printf '%s' "$at" | write_secret_file "$HOME/.saa/key"
  printf '%s' "$rt" | write_secret_file "$REFRESH_FILE"
  return 0
}

maybe_refresh_token() {
  can_auto_refresh || return 0
  local exp now
  exp=$(token_exp_of "$SAA_KEY")
  now=$(date +%s)
  if [[ "$exp" =~ ^[0-9]+$ ]] && [ "$exp" -gt $((now + 60)) ]; then return 0; fi
  if ! refresh_access_token; then
    note "AI 会话自动续期失败，继续用当前令牌"
  fi
  return 0
}

# req 常在 $(...) 子 shell 里执行：子 shell 刷新后改的变量回不到父 shell，
# 每次发请求前从 ~/.saa/key 重读一下最新令牌（只在凭证本来就来自该文件时）
reload_rotated_key() {
  [ "$KEY_SOURCE" = "$HOME/.saa/key" ] || return 0
  [ -f "$HOME/.saa/key" ] || return 0
  local cur
  cur=$(tr -d ' \n\r' < "$HOME/.saa/key" 2>/dev/null || true)
  if [ -n "$cur" ]; then SAA_KEY="$cur"; KEY_ROLE="$(role_of_key "$cur")"; fi
  return 0
}

# ---------------------------------------------------------------- HTTP
req() { # req METHOD PATH [JSON_BODY]
  local method="$1" path="$2" body="${3:-}" tmp rc retried=0
  reload_rotated_key
  while :; do
    tmp="$(mktemp)"
    if [ -n "$body" ]; then
      rc=$(curl -g -sS -o "$tmp" -w '%{http_code}' -X "$method" "$SAA_URL/$path" \
        -H "apikey: $APIKEY" -H "Authorization: Bearer $SAA_KEY" \
        -H "Content-Type: application/json" -H "Prefer: return=representation" \
        --data "$body") || { rm -f "$tmp"; die "网络错误（curl 失败）"; }
    else
      rc=$(curl -g -sS -o "$tmp" -w '%{http_code}' -X "$method" "$SAA_URL/$path" \
        -H "apikey: $APIKEY" -H "Authorization: Bearer $SAA_KEY") || { rm -f "$tmp"; die "网络错误（curl 失败）"; }
    fi
    if [ "$rc" = "401" ] && [ "$retried" = "0" ] && can_auto_refresh; then
      rm -f "$tmp"
      if refresh_access_token; then retried=1; continue; fi
    fi
    break
  done
  if [ "$rc" -ge 400 ]; then
    local msg
    msg=$(jq -r '.message // .error // empty' "$tmp" 2>/dev/null || true)
    echo "❌ HTTP $rc: ${msg:-$(cat "$tmp")}" >&2
    rm -f "$tmp"; exit 1
  fi
  cat "$tmp"; rm -f "$tmp"
}

urlenc() { jq -rn --arg v "$1" '$v|@uri'; }

# 探针专用：失败不退出脚本，只返回 1（自检要统计失败项）
RESP=""
try_req() { # try_req PATH
  local path="$1" tmp rc retried=0
  reload_rotated_key
  while :; do
    tmp="$(mktemp)"
    rc=$(curl -g -sS -o "$tmp" -w '%{http_code}' "$SAA_URL/$path" \
      -H "apikey: $APIKEY" -H "Authorization: Bearer $SAA_KEY") || { rm -f "$tmp"; return 1; }
    if [ "$rc" = "401" ] && [ "$retried" = "0" ] && can_auto_refresh; then
      rm -f "$tmp"
      if refresh_access_token; then retried=1; continue; fi
    fi
    break
  done
  RESP="$(cat "$tmp")"; rm -f "$tmp"
  [ "$rc" -lt 400 ] || return 1
  return 0
}

# ---------------------------------------------------------------- 域
DOMAIN=""; OPT_DOMAIN=""
resolve_domain() {
  if [ -z "$DOMAIN" ]; then
    if [ -n "$OPT_DOMAIN" ]; then DOMAIN="$OPT_DOMAIN"
    elif [ -n "${SAA_DOMAIN:-}" ]; then DOMAIN="$SAA_DOMAIN"
    else
      DOMAIN=$(req GET "domains?select=id&is_active=eq.true&order=sort_order.asc&limit=1" | jq -r '.[0].id // empty')
      [ -n "$DOMAIN" ] || die "没有任何活跃知识库：先用 saa domain-add 建一个"
    fi
  fi
  case "$DOMAIN" in
    [a-z]*[a-z0-9_]*) ;;
    *) die "domain id 必须是小写 slug（^[a-z][a-z0-9_]*$）：$DOMAIN" ;;
  esac
}

scenario_key_of() { printf '%s' "$1" | tr ',' '\n' | sed '/^$/d' | sort -u | paste -sd'+' -; }
tags_csv_of() { printf '%s' "$1" | tr ',' '\n' | sed '/^$/d' | sort -u | paste -sd',' -; }
json_array_of() { printf '%s' "$1" | tr ',' '\n' | sed '/^$/d' | jq -R . | jq -s 'unique|sort'; }

# ---------------------------------------------------------------- jq 算法库
JQ_LIB='
def bygrp($ids; $grpOf): reduce ($ids[]?) as $i ({}; .[($grpOf[$i] // ("#" + $i))] += [$i]);
def dimscore($sel; $grpOf):
  (bygrp(.expected_tags; $grpOf)) as $E
  | (bygrp($sel; $grpOf)) as $S
  | [ $S | keys[] as $g
      | select($E[$g] != null)
      | select([ $S[$g][] as $x | select($E[$g] | index($x) != null) ] | length > 0)
      | ($E[$g] | length) ] as $vals
  | (($vals | length) * 1000) - (($vals | add) // 0);
def leafof($pid; $parts; $seen):
  [ $parts[] | select(.parent_id == $pid) | .child_id ] as $kids
  | [ $kids[] as $c
      | select(($seen | index($c)) == null)
      | ([ $parts[] | select(.parent_id == $c) ] | length) as $n
      | if $n > 0 then leafof($c; $parts; ($seen + [$c]))[] else $c end ] | unique;
def applicable($parts; $techById):
  . as $t
  | ((.expected_tags // []) + [ leafof($t.id; $parts; [$t.id])[] as $lf | ($techById[$lf].expected_tags // [])[] ]) | unique;
def covers_all($sel; $parts; $techById):
  applicable($parts; $techById) as $app
  | [ $sel[] as $x | select(($app | index($x)) == null) ] | length == 0;
def merge_board:
  (reduce .[] as $r ({};
     ($r.technique_id) as $id
     | .[$id] = ((.[$id] // {w:0, battles:0, wins:0, losses:0})
         | .w += ($r.rating * $r.battles) | .battles += $r.battles
         | .wins += $r.wins | .losses += $r.losses)))
  | with_entries(.value |= (. + {rating:(if .battles > 0 then (.w / .battles | round) else 1500 end)}));
def kf($n): if $n < 10 then 48 elif $n < 30 then 32 else 20 end;
def elo($ra; $ba; $rb; $bb; $res):
  (1 / (1 + pow(10; (($rb - $ra) / 400)))) as $ea
  | (if $res == "a" then 1 else 0 end) as $sa
  | {deltaA: (kf($ba) * ($sa - $ea) | round), deltaB: (kf($bb) * ((1 - $sa) - (1 - $ea)) | round)};
def lab($ids; $m): [ $ids[]? | ($m[.] // .) ] | join(" · ");
'

# ---------------------------------------------------------------- 状态
state_get() { # $1=dom $2=key $3=field
  [ -f "$STATE_FILE" ] || return 0
  jq -r --arg d "$1" --arg k "$2" --arg f "$3" '(.domains[$d].scenarios[$k][$f]) // empty' "$STATE_FILE" 2>/dev/null || true
}
state_set() { # $1=dom $2=key $3=offset $4=a $5=b
  mkdir -p "$(dirname "$STATE_FILE")"
  local base='{"version":1,"domains":{}}'
  [ -f "$STATE_FILE" ] && base="$(cat "$STATE_FILE")"
  printf '%s' "$base" | jq --arg d "$1" --arg k "$2" --argjson o "$3" --arg a "$4" --arg b "$5" \
    '.domains[$d] //= {scenarios:{}} | .domains[$d].scenarios //= {}
     | .domains[$d].scenarios[$k] = {offset:$o, last:{a:$a,b:$b}}' > "$STATE_FILE.tmp" \
    && mv "$STATE_FILE.tmp" "$STATE_FILE" && chmod 600 "$STATE_FILE"
}

# ============================================================================
# 知识库
# ============================================================================
cmd_domains() {
  local rows covers
  rows=$(req GET "domain_stats?select=*&order=is_active.desc,sort_order.asc")
  covers=$(req GET "domains?select=id,image_url" | jq 'map({key:.id,value:(.image_url//null)})|from_entries')
  jq -n --argjson r "$rows" --argjson c "$covers" '$r | map({
    id:.domain_id, name:.domain_name, emoji:.emoji, description:.description, image_url:($c[.domain_id]//null),
    is_active:.is_active, techniques:.technique_count, battles:.battle_count,
    tags:.tag_count, last_battle_at:.last_battle_at})'
}

cmd_domain_add() {
  local name="" id="" emoji="🏆" desc="" tags_arg="" sort="100"
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) name="$2"; shift 2 ;;
      --id) id="$2"; shift 2 ;;
      --emoji) emoji="$2"; shift 2 ;;
      --desc) desc="$2"; shift 2 ;;
      --sort) sort="$2"; shift 2 ;;
      --tags|--tag) tags_arg="${tags_arg:+$tags_arg,}$2"; shift 2 ;;
      *) die "domain-add 未知参数: $1" ;;
    esac
  done
  [ -n "$name" ] || die "必填: --name（知识库名称）"
  [ -n "$id" ] || id="$(slugify "$name")"
  case "$id" in [a-z]*[a-z0-9_]*) ;; *) die "domain id 不合法（^[a-z][a-z0-9_]*$）：$id；用 --id 手动指定" ;; esac
  local payload
  payload=$(jq -cn --arg i "$id" --arg n "$name" --arg e "$emoji" --argjson o "$sort" '{id:$i,name:$n,emoji:$e,sort_order:$o}')
  [ -n "$desc" ] && payload=$(printf '%s' "$payload" | jq --arg v "$desc" '.description=$v')
  local created; created=$(req POST "domains" "$payload")
  local rows="[]" it label grp tid
  if [ -n "$tags_arg" ]; then
    IFS=',' read -ra items <<< "$tags_arg"
    for it in "${items[@]}"; do
      [ -n "$it" ] || continue
      label="$it"; grp="其他"; tid=""
      case "$it" in *:*) tid="${it%%:*}"; label="${it#*:}" ;; esac
      case "$label" in *@*) grp="${label##*@}"; label="${label%@*}" ;; esac
      [ -n "$tid" ] || tid="$(slugify "$label")"
      rows=$(printf '%s' "$rows" | jq --arg d "$id" --arg i "$tid" --arg l "$label" --arg g "$grp" \
        '. + [{domain_id:$d,id:$i,label:$l,grp:$g}]')
    done
    req POST "tags" "$rows" >/dev/null
  fi
  jq -n --argjson c "$created" --argjson t "$rows" '{created:$c[0], tags:$t}'
}

cmd_domain_edit() {
  resolve_domain
  local body="{}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) body=$(printf '%s' "$body" | jq --arg v "$2" '.name=$v'); shift 2 ;;
      --emoji) body=$(printf '%s' "$body" | jq --arg v "$2" '.emoji=$v'); shift 2 ;;
      --desc) body=$(printf '%s' "$body" | jq --arg v "$2" '.description=$v'); shift 2 ;;
      --sort) body=$(printf '%s' "$body" | jq --argjson v "$2" '.sort_order=$v'); shift 2 ;;
      --active) body=$(printf '%s' "$body" | jq --argjson v "$2" '.is_active=$v'); shift 2 ;;
      *) die "domain-edit 未知参数: $1" ;;
    esac
  done
  [ "$body" != "{}" ] || die "没有可改的字段（--name --emoji --desc --sort --active）"
  req PATCH "domains?id=eq.$DOMAIN" "$body" | jq --arg d "$DOMAIN" '{domain:$d, updated:.[0]}'
}

# ============================================================================
# 标签
# ============================================================================
cmd_tags() {
  resolve_domain
  local usage="false"
  while [ $# -gt 0 ]; do
    case "$1" in --usage) usage="true"; shift ;; *) die "tags 未知参数: $1" ;; esac
  done
  local tags umap='{}'
  tags=$(req GET "tags?select=id,label,grp,aliases,sort_order&domain_id=eq.$DOMAIN&order=sort_order.asc,label.asc")
  [ "$usage" = "true" ] && umap=$(req GET "tag_usage_stats?select=id,usage_count&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.usage_count})|from_entries')
  jq -n --arg d "$DOMAIN" --argjson t "$tags" --argjson u "$umap" --argjson w "$usage" \
    '{domain:$d, tags:($t|map({id,label,grp,order:.sort_order,aliases:(.aliases//[])} + (if $w then {usage:($u[.id]//0)} else {} end)))}'
}

cmd_tag_add() {
  resolve_domain
  local id="" label="" grp="其他" order="100" aliases=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --id) id="$2"; shift 2 ;;
      --label) label="$2"; shift 2 ;;
      --grp) grp="$2"; shift 2 ;;
      --order) order="$2"; shift 2 ;;
      --aliases) aliases="$2"; shift 2 ;;
      *) die "tag-add 未知参数: $1" ;;
    esac
  done
  [ -n "$label" ] || die "必填: --label"
  [ -n "$id" ] || id="$(slugify "$label")"
  case "$id" in [a-z0-9_]*) ;; *) die "tag id 不合法（^[a-z0-9_]+$）：$id" ;; esac
  local payload
  payload=$(jq -cn --arg d "$DOMAIN" --arg i "$id" --arg l "$label" --arg g "$grp" --argjson o "$order" \
    '{domain_id:$d,id:$i,label:$l,grp:$g,sort_order:$o}')
  [ -n "$aliases" ] && payload=$(printf '%s' "$payload" | jq --arg v "$aliases" '.aliases=($v|split(",")|map(select(length>0)))')
  req POST "tags" "[$payload]" | jq '.[0]'
}

cmd_tag_edit() {
  resolve_domain
  local id="" body="{}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --id) id="$2"; shift 2 ;;
      --label) body=$(printf '%s' "$body" | jq --arg v "$2" '.label=$v'); shift 2 ;;
      --grp) body=$(printf '%s' "$body" | jq --arg v "$2" '.grp=$v'); shift 2 ;;
      --order) body=$(printf '%s' "$body" | jq --argjson v "$2" '.sort_order=$v'); shift 2 ;;
      --aliases) body=$(printf '%s' "$body" | jq --arg v "$2" '.aliases=($v|split(",")|map(select(length>0)))'); shift 2 ;;
      *) die "tag-edit 未知参数: $1" ;;
    esac
  done
  [ -n "$id" ] || die "必填: --id（标签 id，不是显示名）"
  [ "$body" != "{}" ] || die "没有可改的字段（--label --grp --order --aliases）"
  req PATCH "tags?id=eq.$id&domain_id=eq.$DOMAIN" "$body" | jq '.[0] // error("标签不存在")'
}

cmd_tag_delete() {
  resolve_domain
  local id="" yes="false"
  for a in "$@"; do case "$a" in --yes) yes="true" ;; *) id="$a" ;; esac; done
  [ -n "$id" ] || die "必填: --id（标签 id；用 saa tags --usage 查）"
  local rows usage count
  rows=$(req GET "tags?select=id,label,grp&domain_id=eq.$DOMAIN&id=eq.$id")
  [ "$(printf '%s' "$rows" | jq 'length')" = "1" ] || die "标签不存在：$DOMAIN/$id"
  count=$(req GET "tag_usage_stats?select=usage_count&domain_id=eq.$DOMAIN&id=eq.$id" | jq -r '.[0].usage_count // 0')
  if [ "$yes" != "true" ]; then
    printf '%s' "$rows" | jq --argjson n "$count" '{dry_run:true, tag:.[0], used_in_battles:$n,
      tip:(if $n>0 then "\($n) 场对战用过它：删除后历史对战仍在，但场景名里这个标签会显示成 id。确认加 --yes" else "确认加 --yes" end)}'
    return
  fi
  req DELETE "tags?id=eq.$id&domain_id=eq.$DOMAIN" >/dev/null
  printf '%s' "$rows" | jq --argjson n "$count" '{deleted:.[0], used_in_battles:$n, tip:"历史对战不动（场景键是快照）"}'
}

cmd_domain_delete() {
  resolve_domain
  local yes="false"
  for a in "$@"; do [ "$a" = "--yes" ] && yes="true"; done
  local stats
  stats=$(req GET "domain_stats?select=*&domain_id=eq.$DOMAIN")
  [ "$(printf '%s' "$stats" | jq 'length')" = "1" ] || die "知识库不存在：$DOMAIN"
  if [ "$yes" != "true" ]; then
    printf '%s' "$stats" | jq --arg d "$DOMAIN" '{dry_run:true, would_delete:{
      domain:$d, name:.[0].domain_name, techniques:.[0].technique_count,
      battles:.[0].battle_count, tags:.[0].tag_count},
      tip:"这是删库（不可撤销）。只想下架请用 domain-edit --active false；确认删除加 --yes"}'
    return
  fi
  local deleted='{}' table rows n
  for table in pair_flags battles techniques tags; do
    rows=$(req GET "$table?select=*&domain_id=eq.$DOMAIN")
    n=$(printf '%s' "$rows" | jq 'length')
    deleted=$(printf '%s' "$deleted" | jq --arg t "$table" --argjson n "$n" '.[$t]=$n')
    [ "$n" -gt 0 ] && req DELETE "$table?domain_id=eq.$DOMAIN" >/dev/null
  done
  req DELETE "domains?id=eq.$DOMAIN" >/dev/null
  local left; left=$(req GET "domain_stats?select=domain_id&domain_id=eq.$DOMAIN" | jq 'length')
  [ "$left" = "0" ] || die "删除后仍有残留：$DOMAIN"
  jq -n --arg d "$DOMAIN" --argjson r "$deleted" '{deleted_domain:$d, rows_removed:$r, verified:"已确认知识库不存在"}'
}

# ============================================================================
# 技巧
# ============================================================================
tech_stats_map() {
  req GET "technique_rating_stats?select=*&domain_id=eq.$DOMAIN" \
    | jq 'map({key:.technique_id,value:{rating:.overall_rating,battles:.battles,wins:.wins,losses:.losses}})|from_entries'
}

resolve_technique() { # $1=uuid|名称 → 整行 JSON
  local ref="$1" rows n
  [ -n "$ref" ] || die "缺少技巧标识（uuid 或名称）"
  if printf '%s' "$ref" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'; then
    rows=$(req GET "techniques?select=*&id=eq.$ref&limit=1")
    [ "$(printf '%s' "$rows" | jq 'length')" = "1" ] || die "技巧不存在：$ref"
    printf '%s' "$rows" | jq '.[0]'; return
  fi
  rows=$(req GET "techniques?select=*&domain_id=eq.$DOMAIN&name=eq.$(urlenc "$ref")&limit=5")
  if [ "$(printf '%s' "$rows" | jq 'length')" = "1" ]; then printf '%s' "$rows" | jq '.[0]'; return; fi
  rows=$(req GET "techniques?select=id,name,is_active&domain_id=eq.$DOMAIN&name=ilike.*$(urlenc "$ref")*&limit=10")
  n=$(printf '%s' "$rows" | jq 'length')
  case "$n" in
    0) die "技巧不存在：$ref（用 saa techniques <关键词> 查）" ;;
    1) req GET "techniques?select=*&id=eq.$(printf '%s' "$rows" | jq -r '.[0].id')&limit=1" | jq '.[0]' ;;
    *) die "技巧名「$ref」匹配到 $n 条，请用 uuid：$(printf '%s' "$rows" | jq -r '.[] | "\(.id) \(.name)"' | paste -sd';' -)" ;;
  esac
}

cmd_techniques() {
  resolve_domain
  local kw="${1:-}" limit="30" all="false" tagids=""
  if [ $# -gt 0 ]; then shift; fi
  while [ $# -gt 0 ]; do
    case "$1" in
      --limit) limit="$2"; shift 2 ;;
      --all) all="true"; shift ;;
      --tag|--tags) tagids="$2"; shift 2 ;;
      *) die "techniques 未知参数: $1" ;;
    esac
  done
  local path="techniques?select=id,name,detail,problem,source,note,expected_tags,is_active,image_url,created_at&domain_id=eq.$DOMAIN&order=is_active.desc,created_at.desc&limit=$limit"
  [ "$all" = "true" ] || path="$path&is_active=eq.true"
  [ -n "$tagids" ] && path="$path&expected_tags=cs.{$(tags_csv_of "$tagids")}"
  [ -n "$kw" ] && path="$path&or=(name.ilike.*$(urlenc "$kw")*,detail.ilike.*$(urlenc "$kw")*,problem.ilike.*$(urlenc "$kw")*)"
  local rows stats names
  rows=$(req GET "$path"); stats=$(tech_stats_map)
  names=$(req GET "tags?select=id,label&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.label})|from_entries')
  jq -n --arg d "$DOMAIN" --argjson r "$rows" --argjson s "$stats" --argjson m "$names" "$JQ_LIB 
    {domain:\$d, count:(\$r|length), techniques:(\$r|map(
      {id,name,detail,problem,image_url:(.image_url//null),is_active,
       tags:{ids:.expected_tags, labels: lab(.expected_tags; \$m)},
       rating:(\$s[.id].rating//1500), battles:(\$s[.id].battles//0),
       wins:(\$s[.id].wins//0), losses:(\$s[.id].losses//0)}))}"
}

cmd_tech_get() {
  resolve_domain
  local t; t=$(resolve_technique "${1:-}")
  local id; id=$(printf '%s' "$t" | jq -r '.id')
  local stats names parts
  stats=$(tech_stats_map)
  names=$(req GET "tags?select=id,label&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.label})|from_entries')
  parts=$(req GET "technique_parts?select=child_id&parent_id=eq.$id")
  jq -n --arg d "$DOMAIN" --argjson t "$t" --argjson s "$stats" --argjson m "$names" --argjson p "$parts" "$JQ_LIB 
    \$t as \$x | {domain:\$d, technique:(\$x + {tags:{ids:\$x.expected_tags, labels: lab(\$x.expected_tags; \$m)},
      parts:[\$p[].child_id], rating:(\$s[\$x.id].rating//1500), battles:(\$s[\$x.id].battles//0),
      wins:(\$s[\$x.id].wins//0), losses:(\$s[\$x.id].losses//0)})}"
}

tech_body() { # 剩余参数 → 字段对象（写进 BODY）
  BODY="{}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) BODY=$(printf '%s' "$BODY" | jq --arg v "$2" '.name=$v'); shift 2 ;;
      --detail) BODY=$(printf '%s' "$BODY" | jq --arg v "$2" '.detail=$v'); shift 2 ;;
      --problem) BODY=$(printf '%s' "$BODY" | jq --arg v "$2" '.problem=$v'); shift 2 ;;
      --source) BODY=$(printf '%s' "$BODY" | jq --arg v "$2" '.source=$v'); shift 2 ;;
      --note) BODY=$(printf '%s' "$BODY" | jq --arg v "$2" '.note=$v'); shift 2 ;;
      --tag|--tags) BODY=$(printf '%s' "$BODY" | jq --argjson v "$(json_array_of "$2")" '.expected_tags=$v'); shift 2 ;;
      --inactive) BODY=$(printf '%s' "$BODY" | jq '.is_active=false'); shift ;;
      --active) BODY=$(printf '%s' "$BODY" | jq --argjson v "${2:-true}" '.is_active=$v'); shift 2 ;;
      --image-url) BODY=$(printf '%s' "$BODY" | jq --arg v "$2" '.image_url=(if $v=="" then null else $v end)'); shift 2 ;;
      *) die "未知参数: $1（可用 --name --detail --problem --source --note --tag --inactive --image-url）" ;;
    esac
  done
}

cmd_tech_add() {
  resolve_domain
  local name="" rest=()
  while [ $# -gt 0 ]; do
    case "$1" in --name) name="$2"; shift 2 ;; *) rest+=("$1"); shift ;; esac
  done
  [ -n "$name" ] || die "必填: --name（至少给个技巧名）"
  if [ ${#rest[@]} -gt 0 ]; then tech_body "${rest[@]}"; else BODY="{}"; fi
  BODY=$(printf '%s' "$BODY" | jq --arg d "$DOMAIN" --arg n "$name" '. + {domain_id:$d, name:$n} | if has("is_active") then . else . + {is_active:true} end')
  local created names
  created=$(req POST "techniques" "$BODY")
  names=$(req GET "tags?select=id,label&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.label})|from_entries')
  jq -n --argjson c "$created" --argjson m "$names" "$JQ_LIB 
    \$c[0] as \$x | {created:\$x, tags:{ids:\$x.expected_tags, labels: lab(\$x.expected_tags; \$m)}}"
}

cmd_tech_edit() {
  resolve_domain
  local ref="${1:-}"; if [ $# -gt 0 ]; then shift; fi
  local t; t=$(resolve_technique "$ref")
  local id; id=$(printf '%s' "$t" | jq -r '.id')
  if [ $# -gt 0 ]; then tech_body "$@"; else BODY="{}"; fi
  [ "$BODY" != "{}" ] || die "没有可改的字段（--name --detail --problem --source --note --tag --inactive）"
  BODY=$(printf '%s' "$BODY" | jq --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '. + {updated_at:$ts}')
  req PATCH "techniques?id=eq.$id" "$BODY" | jq '{updated:.[0]}'
}

cmd_tech_active() { # $1=true|false $2=ref
  resolve_domain
  local want="$1" t id name
  t=$(resolve_technique "${2:-}")
  id=$(printf '%s' "$t" | jq -r '.id'); name=$(printf '%s' "$t" | jq -r '.name')
  req PATCH "techniques?id=eq.$id" "{\"is_active\":$want}" \
    | jq --arg n "$name" --argjson w "$want" '{id:.[0].id, name:$n, is_active:$w, updated:.[0]}'
}

cmd_tech_delete() {
  resolve_domain
  local ref="" yes="false"
  for a in "$@"; do
    case "$a" in --yes) yes="true" ;; *) ref="$a" ;; esac
  done
  local t id; t=$(resolve_technique "$ref"); id=$(printf '%s' "$t" | jq -r '.id')
  [ "$yes" = "true" ] || die "删除技巧需要 --yes（先备份：saa tech-get $id > tech.json）"
  local out
  if ! out=$(req DELETE "techniques?id=eq.$id" 2>&1); then
    echo "$out" | grep -q '23503\|foreign key' && die "该技巧有对战记录，删不掉（RESTRICT）；改用 saa tech-archive $id"
    die "$out"
  fi
  printf '%s' "$t" | jq '{deleted:{id:.id,name:.name}}'
}

# ============================================================================
# 图片上云（桶 skill-arena：public 读，service_role 写）
# ============================================================================
sniff_image_mime() { # $1=file → image/webp|image/jpeg|image/png|image/gif（按文件头，与 Node 版一致）
  local f="$1" h
  h=$(od -An -tx1 -N12 "$f" 2>/dev/null | tr -d ' \n')
  case "$h" in
    89504e470d0a1a0a*) echo image/png ;;
    ffd8ff*) echo image/jpeg ;;
    474946383[79]61*) echo image/gif ;;
    52494646[0-9a-f][0-9a-f][0-9a-f][0-9a-f]57454250*) echo image/webp ;;
    *) return 1 ;;
  esac
}

ext_of_mime() {
  case "$1" in
    image/webp) echo webp ;;
    image/jpeg) echo jpg ;;
    image/png) echo png ;;
    image/gif) echo gif ;;
  esac
}

storage_upload() { # $1=objectPath $2=file $3=mime；结果写 STORAGE_HTTP
  local path="$1" file="$2" mime="$3" tmp rc
  tmp="$(mktemp)"
  rc=$(curl -g -sS -o "$tmp" -w '%{http_code}' -X POST "$STORAGE_URL/object/$IMAGE_BUCKET/$path" \
    -H "apikey: $APIKEY" -H "Authorization: Bearer $SAA_KEY" \
    -H "Content-Type: $mime" -H "x-upsert: true" -H "cache-control: 0" \
    --data-binary "@$file") || { rm -f "$tmp"; die "上传失败（curl 失败）"; }
  STORAGE_HTTP="$rc"
  if [ "$rc" -ge 400 ]; then
    local msg
    msg=$(jq -r '.message // .error // empty' "$tmp" 2>/dev/null || true)
    echo "❌ Storage HTTP $rc: ${msg:-$(cat "$tmp")}" >&2
    rm -f "$tmp"; exit 1
  fi
  rm -f "$tmp"
}

# 解析挂载目标：写 TARGET_TYPE/TARGET_ID/TARGET_NAME/TARGET_TABLE/TARGET_PATH/TARGET_CURRENT
resolve_image_target() { # $1=--technique 值（可空） $2=是否 domain-cover（true|false）
  local tech="$1" cover="$2" row
  if [ -n "$tech" ] && [ "$cover" = "true" ]; then
    die "--technique 与 --domain-cover 只能选一个"
  fi
  if [ -n "$tech" ]; then
    resolve_domain
    row=$(resolve_technique "$tech")
    TARGET_TYPE="technique"
    TARGET_ID=$(printf '%s' "$row" | jq -r '.id')
    TARGET_NAME=$(printf '%s' "$row" | jq -r '.name')
    TARGET_TABLE="techniques"
    TARGET_CURRENT=$(printf '%s' "$row" | jq -r '.image_url // ""')
    TARGET_PATH="techniques/$TARGET_ID/cover"
    return 0
  fi
  if [ "$cover" = "true" ]; then
    resolve_domain
    row=$(req GET "domains?select=id,name,image_url&id=eq.$DOMAIN")
    [ "$(printf '%s' "$row" | jq 'length')" -gt 0 ] || die "知识库不存在：$DOMAIN"
    TARGET_TYPE="domain"
    TARGET_ID="$DOMAIN"
    TARGET_NAME=$(printf '%s' "$row" | jq -r '.[0].name')
    TARGET_TABLE="domains"
    TARGET_CURRENT=$(printf '%s' "$row" | jq -r '.[0].image_url // ""')
    TARGET_PATH="domains/$TARGET_ID/cover"
    return 0
  fi
  die "缺少挂载对象：--technique <uuid|名称> 或 --domain-cover [--domain X]"
}

cmd_image_upload() {
  local file="" tech="" cover="false"
  while [ $# -gt 0 ]; do
    case "$1" in
      --technique) tech="$2"; shift 2 ;;
      --domain-cover) cover="true"; shift ;;
      --file) file="$2"; shift 2 ;;
      -*) die "image-upload 未知参数: $1" ;;
      *) file="$1"; shift ;;
    esac
  done
  [ -n "$file" ] || die "必填: 图片路径（saa image-upload ./cover.webp --technique <uuid|名称>）"
  [ -f "$file" ] || die "文件不存在：$file"
  local size mime
  size=$(wc -c < "$file" | tr -d ' ')
  [ "$size" -gt 0 ] || die "文件是空的：$file"
  [ "$size" -le "$IMAGE_MAX_BYTES" ] || die "图片 $size 字节，超过桶上限 $IMAGE_MAX_BYTES（5 MB）"
  mime=$(sniff_image_mime "$file") || die "不支持的图片类型（只收 webp/jpeg/png/gif）"

  resolve_image_target "$tech" "$cover"
  local object_path="$TARGET_PATH.$(ext_of_mime "$mime")"
  storage_upload "$object_path" "$file" "$mime"
  # ?v= 版本号：同路径覆盖时边缘缓存还攥着旧图，带版本号换图立刻可见
  local public_url="$STORAGE_URL/object/public/$IMAGE_BUCKET/$object_path?v=$(date +%s)-$$"
  local vrc vtype vbytes
  read -r vrc vtype vbytes <<< "$(curl -g -sS -o /dev/null -w '%{http_code} %{content_type} %{size_download}' "$public_url")"

  local body resp attached
  body=$(jq -nc --arg u "$public_url" '{image_url:$u}')
  if [ "$TARGET_TYPE" = "technique" ]; then
    body=$(printf '%s' "$body" | jq --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '. + {updated_at:$ts}')
  fi
  resp=$(req PATCH "$TARGET_TABLE?id=eq.$TARGET_ID" "$body")
  attached=$(printf '%s' "$resp" | jq -r --arg u "$public_url" '.[0].image_url == $u')

  jq -n --arg type "$TARGET_TYPE" --arg id "$TARGET_ID" --arg name "$TARGET_NAME" \
    --arg url "$public_url" --arg path "$object_path" --arg mime "$mime" --arg prev "$TARGET_CURRENT" \
    --argjson bytes "$size" --argjson up "$STORAGE_HTTP" --argjson vrc "$vrc" --argjson vbytes "$vbytes" \
    --arg vtype "$vtype" --argjson attached "$attached" \
    '{ok:(($vrc == 200) and ($vbytes == $bytes)),
      target:{type:$type, id:$id, name:$name}, bucket:"skill-arena", object_path:$path,
      public_url:$url, bytes:$bytes, mime:$mime, upload_http:$up,
      verify:{status:$vrc, bytes:$vbytes, content_type:$vtype, bytes_match:($vbytes == $bytes)},
      attached:$attached, replaced:(if $prev == "" then null else $prev end)}'
}

cmd_image_clear() {
  local tech="" cover="false" keep="false"
  while [ $# -gt 0 ]; do
    case "$1" in
      --technique) tech="$2"; shift 2 ;;
      --domain-cover) cover="true"; shift ;;
      --keep-object) keep="true"; shift ;;
      -*) die "image-clear 未知参数: $1" ;;
      *) die "image-clear 不接受位置参数: $1" ;;
    esac
  done
  resolve_image_target "$tech" "$cover"
  local previous="$TARGET_CURRENT" object_path="" object_deleted="null" rc
  if [ -n "$previous" ]; then
    case "$previous" in
      # 去掉 ?v= 版本号：那是给缓存用的，不属于对象路径
      */object/public/$IMAGE_BUCKET/*) object_path="${previous#*/object/public/$IMAGE_BUCKET/}"; object_path="${object_path%%\?*}" ;;
    esac
  fi
  if [ -n "$object_path" ] && [ "$keep" != "true" ]; then
    rc=$(curl -g -sS -o /dev/null -w '%{http_code}' -X DELETE "$STORAGE_URL/object/$IMAGE_BUCKET/$object_path" \
      -H "apikey: $APIKEY" -H "Authorization: Bearer $SAA_KEY") || rc="000"
    object_deleted=$(jq -nc --argjson s "$rc" --argjson ok "$([ "$rc" -lt 400 ] && echo true || echo false)" '{status:$s, ok:$ok}')
  fi
  local body resp
  body='{"image_url":null}'
  if [ "$TARGET_TYPE" = "technique" ]; then
    body=$(printf '%s' "$body" | jq --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '. + {updated_at:$ts}')
  fi
  resp=$(req PATCH "$TARGET_TABLE?id=eq.$TARGET_ID" "$body")
  jq -n --arg type "$TARGET_TYPE" --arg id "$TARGET_ID" --arg name "$TARGET_NAME" \
    --arg prev "$previous" --arg op "$object_path" --argjson od "$object_deleted" \
    --argjson cleared "$(printf '%s' "$resp" | jq '.[0].image_url == null')" \
    '{cleared:$cleared, target:{type:$type,id:$id,name:$name}, previous_url:(if $prev=="" then null else $prev end),
      object_path:(if $op=="" then null else $op end), object_deleted:$od}'
}

# ============================================================================
# 抽签
# ============================================================================
fetch_board() { # $1=key $2=tags_csv → {id:{rating,battles,wins,losses}}
  local key="$1" csv="$2" keys inlist
  keys=$(req GET "scenario_stats?select=scenario_key&domain_id=eq.$DOMAIN&tag_ids=cs.{$csv}" | jq -r '.[].scenario_key')
  keys=$(printf '%s\n%s\n' "$key" "$keys" | sed '/^$/d' | sort -u)
  inlist=$(printf '%s' "$keys" | jq -Rr '"\"\(@uri)\""' | paste -sd',' -)
  req GET "leaderboard?select=*&domain_id=eq.$DOMAIN&scenario_key=in.($inlist)" \
    | jq "$JQ_LIB  merge_board"
}

cmd_pair() {
  resolve_domain
  local tagids="" mode="high" exclude="" nostate="false"
  while [ $# -gt 0 ]; do
    case "$1" in
      --tag|--tags) tagids="$2"; shift 2 ;;
      --mode) mode="$2"; shift 2 ;;
      --exclude) exclude="$2"; shift 2 ;;
      --no-state) nostate="true"; shift ;;
      *) die "pair 未知参数: $1" ;;
    esac
  done
  local csv="" key=""
  [ -n "$tagids" ] && { csv=$(tags_csv_of "$tagids"); key=$(scenario_key_of "$tagids"); }
  [ -n "$key" ] || note "未给 --tag：本对不代表任何场景，积分/避让都不适用"

  local grpOf techs parts techById board excluded flags sel names
  grpOf=$(req GET "tags?select=id,grp&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.grp})|from_entries')
  names=$(req GET "tags?select=id,label&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.label})|from_entries')
  techs=$(req GET "techniques?select=id,name,detail,problem,source,expected_tags,created_at&domain_id=eq.$DOMAIN&is_active=eq.true")
  parts=$(req GET "technique_parts?select=parent_id,child_id")
  techById=$(printf '%s' "$techs" | jq 'map({key:.id,value:{expected_tags:(.expected_tags//[])}})|from_entries')
  sel='[]'; [ -n "$csv" ] && sel=$(json_array_of "$csv")
  board='{}'; excluded='[]'; flags='[]'
  if [ -n "$key" ]; then
    board=$(fetch_board "$key" "$csv")
    excluded=$(req GET "excluded_combos?select=technique_id&scenario_key=eq.$(urlenc "$key")" | jq '[.[].technique_id]')
    flags=$(req GET "pair_flags?select=a_id,b_id,skip_count&scenario_key=eq.$(urlenc "$key")&domain_id=eq.$DOMAIN")
  fi

  local baseJson prefJson ratJson uniJson pool source n
  # 1) 历史排除名单（双败期数据）先滤，滤完不足 2 条就不启用（宁可抽到，不能抽空）
  baseJson=$(printf '%s' "$techs" | jq --argjson ex "$excluded" '
    if ($ex|length) > 0 then
      (map(select(.id as $i | ($ex|index($i)) == null))) as $f
      | if ($f|length) >= 2 then $f else . end
    else . end')
  # 2) 属于该场景（场景 ⊆ 适用标签，含组合技展开）
  prefJson=$(printf '%s' "$baseJson" | jq --argjson sel "$sel" --argjson parts "$parts" --argjson techById "$techById" "$JQ_LIB
    map(select(covers_all(\$sel; \$parts; \$techById)))")
  # 3) 该场景榜上有名的技巧
  ratJson=$(printf '%s' "$baseJson" | jq --argjson rated "$(printf '%s' "$board" | jq 'keys')" '
    map(select(.id as $i | ($rated|index($i)) != null))')
  # 4) 按档位取池（顺序与网页 drawPair 一致）
  uniJson=$(jq -n --argjson a "$prefJson" --argjson b "$ratJson" '$a + $b | unique_by(.id)')
  if [ "$mode" = "high" ]; then pool="$uniJson"; else pool="$prefJson"; fi
  source="预计适用场景"
  n=$(printf '%s' "$pool" | jq 'length')
  if [ "$n" -lt 2 ]; then pool="$uniJson"; source="该场景打过对"; n=$(printf '%s' "$pool" | jq 'length'); fi
  if [ "$n" -lt 2 ]; then pool="$baseJson"; source="全部活跃技巧"; n=$(printf '%s' "$pool" | jq 'length'); fi
  [ "$n" -ge 2 ] || die "池子不足 2 条，无法抽签（先 tech-add 或放宽 --tag）"

  local sorted
  sorted=$(printf '%s' "$pool" | jq --argjson sel "$sel" --argjson g "$grpOf" --argjson b "$board" --arg m "$mode" "$JQ_LIB 
    map(. + {_dim: dimscore(\$sel; \$g),
             _sub: (if \$m == \"recent\" then (.created_at // \"\") else (\$b[.id].rating // 1500) end)})
    | sort_by([(-._dim), (-._sub), .name])")
  [ -n "$exclude" ] && sorted=$(printf '%s' "$sorted" | jq --arg e "$exclude" 'map(select(.id != $e))')
  n=$(printf '%s' "$sorted" | jq 'length')
  [ "$n" -ge 2 ] || die "排除后池子不足 2 条"

  local avoid offset last_a last_b
  avoid=$(printf '%s' "$flags" | jq 'reduce .[] as $f ({}; .[(if $f.a_id < $f.b_id then ($f.a_id + "|" + $f.b_id) else ($f.b_id + "|" + $f.a_id) end)] = $f.skip_count)')
  offset=0; last_a=""; last_b=""
  if [ "$nostate" != "true" ] && [ -n "$key" ]; then
    offset=$(state_get "$DOMAIN" "$key" offset); offset=${offset:-0}
    last_a=$(state_get "$DOMAIN" "$key" "last.a"); last_b=$(state_get "$DOMAIN" "$key" "last.b")
  fi
  local maxstep=$(( n - 1 )) step=$(( ${offset:-0} % (n - 1) ))
  local PAIR_A_IDX=0 PAIR_B_IDX=1

  pick_from() { # $1=start；结果写 PAIR_A_IDX/PAIR_B_IDX
    local start="$1" t a b aid bid c r fb_a="" fb_b="" fb_c=""
    for t in 0 1 2; do
      a=$(( (start + t) % n )); b=$(( (start + t + 1) % n ))
      aid=$(printf '%s' "$sorted" | jq -r --argjson i "$a" '.[$i].id')
      bid=$(printf '%s' "$sorted" | jq -r --argjson i "$b" '.[$i].id')
      [ "$aid" = "$bid" ] && continue
      if [ -n "${SKIP_A:-}" ] && { { [ "$aid" = "$SKIP_A" ] && [ "$bid" = "$SKIP_B" ]; } || { [ "$aid" = "$SKIP_B" ] && [ "$bid" = "$SKIP_A" ]; }; }; then
        continue
      fi
      if [ "$aid" \< "$bid" ]; then c=$(printf '%s' "$avoid" | jq -r --arg k "$aid|$bid" '.[$k] // 0')
      else c=$(printf '%s' "$avoid" | jq -r --arg k "$bid|$aid" '.[$k] // 0'); fi
      c=${c:-0}
      if [ "$c" -eq 0 ]; then PAIR_A_IDX=$a; PAIR_B_IDX=$b; return 0; fi
      if [ -z "$fb_c" ] || [ "$c" -lt "$fb_c" ]; then fb_a=$a; fb_b=$b; fb_c=$c; fi
      r=$(( RANDOM % 10000 ))
      if [ "$r" -lt $(( 10000 / (1 + c) )) ]; then PAIR_A_IDX=$a; PAIR_B_IDX=$b; return 0; fi
    done
    if [ -n "$fb_c" ]; then PAIR_A_IDX=$fb_a; PAIR_B_IDX=$fb_b; return 0; fi
    PAIR_A_IDX=$(( start % n )); PAIR_B_IDX=$(( (start + 1) % n )); return 0
  }

  SKIP_A=""; SKIP_B=""
  pick_from "$step"
  local aid bid
  aid=$(printf '%s' "$sorted" | jq -r --argjson i "$PAIR_A_IDX" '.[$i].id')
  bid=$(printf '%s' "$sorted" | jq -r --argjson i "$PAIR_B_IDX" '.[$i].id')
  if [ -n "$last_a" ] && { { [ "$aid" = "$last_a" ] && [ "$bid" = "$last_b" ]; } || { [ "$aid" = "$last_b" ] && [ "$bid" = "$last_a" ]; }; }; then
    pick_from $(( (step + 1) % (n - 1) ))
  fi
  aid=$(printf '%s' "$sorted" | jq -r --argjson i "$PAIR_A_IDX" '.[$i].id')
  bid=$(printf '%s' "$sorted" | jq -r --argjson i "$PAIR_B_IDX" '.[$i].id')
  if [ "$nostate" != "true" ] && [ -n "$key" ]; then
    state_set "$DOMAIN" "$key" $(( (${offset:-0} + 1) % (n - 1) )) "$aid" "$bid"
  fi

  jq -n --arg d "$DOMAIN" --arg key "$key" --argjson sel "$sel" --argjson sorted "$sorted" \
    --argjson ai "$PAIR_A_IDX" --argjson bi "$PAIR_B_IDX" --argjson b "$board" --argjson m "$names" \
    --argjson n "$n" --arg src "$source" --argjson total "$(printf '%s' "$techs" | jq 'length')" \
    --argjson csv "$(if [ -n "$csv" ]; then json_array_of "$csv"; else echo '[]'; fi)" "$JQ_LIB 
    \$sorted[\$ai] as \$A | \$sorted[\$bi] as \$B
    | {domain:\$d, scenario:{key:(if \$key == \"\" then null else \$key end), tags:\$csv, labels: lab(\$csv; \$m)},
       pool:{size:\$n, source:\$src, total_active:\$total},
       a:(\$A + {tags:{ids:\$A.expected_tags, labels: lab(\$A.expected_tags; \$m)},
          rating:(\$b[\$A.id].rating//1500), battles:(\$b[\$A.id].battles//0)}),
       b:(\$B + {tags:{ids:\$B.expected_tags, labels: lab(\$B.expected_tags; \$m)},
          rating:(\$b[\$B.id].rating//1500), battles:(\$b[\$B.id].battles//0)})}"
}

# ============================================================================
# 记分 / 避让
# ============================================================================
cmd_vote() {
  resolve_domain
  local a="" b="" winner="" tags="" date="" note_text="" ctx=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --a) a="$2"; shift 2 ;;
      --b) b="$2"; shift 2 ;;
      --winner) winner="$2"; shift 2 ;;
      --tag|--tags) tags="$2"; shift 2 ;;
      --date) date="$2"; shift 2 ;;
      --note) note_text="$2"; shift 2 ;;
      --context) ctx="$2"; shift 2 ;;
      *) die "vote 未知参数: $1" ;;
    esac
  done
  [ -n "$ctx" ] && note "--context 已废弃（battles.context 列已删除），本次忽略；如需备注用 --note"
  [ -n "$a" ] && [ -n "$b" ] && [ -n "$winner" ] && [ -n "$tags" ] || die "必填: --a --b --winner a|b --tag id,id"
  case "$winner" in a|b) ;; *) die "--winner 只能是 a 或 b（无平局）" ;; esac
  local ta tb aid bid an bn
  ta=$(resolve_technique "$a"); tb=$(resolve_technique "$b")
  aid=$(printf '%s' "$ta" | jq -r '.id'); bid=$(printf '%s' "$tb" | jq -r '.id')
  an=$(printf '%s' "$ta" | jq -r '.name'); bn=$(printf '%s' "$tb" | jq -r '.name')
  [ "$aid" != "$bid" ] || die "--a 与 --b 不能是同一条技巧"
  local csv key board
  csv=$(tags_csv_of "$tags"); key=$(scenario_key_of "$tags")
  board=$(fetch_board "$key" "$csv")

  local payload
  payload=$(jq -cn --arg d "$DOMAIN" --arg a "$aid" --arg b "$bid" --arg r "$winner" --argjson t "$(json_array_of "$csv")" \
    '{domain_id:$d,a_id:$a,b_id:$b,result:$r,tag_ids:$t}')
  [ -n "$date" ] && payload=$(printf '%s' "$payload" | jq --arg v "$date" '.occurred_on=$v')
  [ -n "$note_text" ] && payload=$(printf '%s' "$payload" | jq --arg v "$note_text" '.note=$v')

  local inserted bkey ratings pred
  inserted=$(req POST "battles" "[$payload]")
  bkey=$(printf '%s' "$inserted" | jq -r '.[0].scenario_key')
  ratings=$(req GET "ratings?select=technique_id,scenario_key,rating,battles,wins,losses&scenario_key=eq.$(urlenc "$bkey")&technique_id=in.($aid,$bid)")
  pred=$(jq -n --argjson board "$board" --arg a "$aid" --arg b "$bid" --arg r "$winner" "$JQ_LIB 
    elo((\$board[\$a].rating//1500); (\$board[\$a].battles//0); (\$board[\$b].rating//1500); (\$board[\$b].battles//0); \$r)")
  jq -n --argjson bt "$inserted" --argjson r "$ratings" --argjson p "$pred" --arg an "$an" --arg bn "$bn" --arg w "$winner" \
    --arg d "$DOMAIN" '{domain:$d, battle:$bt[0], winner:(if $w=="a" then $an else $bn end),
      predicted_delta:{a:$p.deltaA, b:$p.deltaB}, latest_ratings:$r,
      tip:"积分已由触发器重放；该对的避让计数同时清零"}'
}

cmd_skip() {
  resolve_domain
  local a="" b="" tags=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --a) a="$2"; shift 2 ;;
      --b) b="$2"; shift 2 ;;
      --tag|--tags) tags="$2"; shift 2 ;;
      *) die "skip 未知参数: $1" ;;
    esac
  done
  [ -n "$a" ] && [ -n "$b" ] && [ -n "$tags" ] || die "必填: --a --b --tag id,id（场景）"
  local ta tb aid bid key
  ta=$(resolve_technique "$a"); tb=$(resolve_technique "$b")
  aid=$(printf '%s' "$ta" | jq -r '.id'); bid=$(printf '%s' "$tb" | jq -r '.id')
  [ "$aid" != "$bid" ] || die "--a 与 --b 不能是同一条技巧"
  key=$(scenario_key_of "$tags")
  local body count
  body=$(jq -cn --arg a "$aid" --arg b "$bid" --arg k "$key" '{p_a:$a,p_b:$b,p_scenario_key:$k}')
  count=$(req POST "rpc/arena_bump_pair_flag" "$body" | jq -r 'if type=="number" then . else 1 end')
  jq -n --arg d "$DOMAIN" --arg k "$key" --arg an "$(printf '%s' "$ta" | jq -r '.name')" --arg bn "$(printf '%s' "$tb" | jq -r '.name')" --argjson n "$count" \
    '{domain:$d, scenario:$k, a:{name:$an}, b:{name:$bn}, skip_count:$n,
      skip_probability:(((($n*100)/($n+1))|floor|tostring)+"%"),
      tip:"只降权不封杀：下次抽到这一对的概率 = 1/(1+N)"}'
}

cmd_avoid() {
  resolve_domain
  local tags=""
  while [ $# -gt 0 ]; do
    case "$1" in --tag|--tags) tags="$2"; shift 2 ;; *) die "avoid 未知参数: $1" ;; esac
  done
  local q="pair_flags?select=a_id,b_id,scenario_key,skip_count,last_skip_at&domain_id=eq.$DOMAIN&order=skip_count.desc" key=""
  if [ -n "$tags" ]; then key=$(scenario_key_of "$tags"); q="$q&scenario_key=eq.$(urlenc "$key")"; fi
  local flags names
  flags=$(req GET "$q")
  names=$(req GET "techniques?select=id,name&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.name})|from_entries')
  jq -n --arg d "$DOMAIN" --arg k "$key" --argjson f "$flags" --argjson n "$names" \
    '{domain:$d, scenario:(if $k=="" then "（全部场景）" else $k end),
      items:($f|map(.skip_count as $c | {a:{id:.a_id,name:($n[.a_id]//"（已删）")}, b:{id:.b_id,name:($n[.b_id]//"（已删）")},
        scenario:.scenario_key, skip_count:$c,
        skip_probability:(((($c*100)/($c+1))|floor|tostring)+"%"), last_skip_at})),
      tip:"撤销：saa avoid-clear --a <id> --b <id> --tag <本场景标签>"}'
}

cmd_avoid_clear() {
  resolve_domain
  local a="" b="" tags=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --a) a="$2"; shift 2 ;;
      --b) b="$2"; shift 2 ;;
      --tag|--tags) tags="$2"; shift 2 ;;
      *) die "avoid-clear 未知参数: $1" ;;
    esac
  done
  [ -n "$a" ] && [ -n "$b" ] && [ -n "$tags" ] || die "必填: --a --b --tag id,id"
  local ta tb aid bid lo hi key
  ta=$(resolve_technique "$a"); tb=$(resolve_technique "$b")
  aid=$(printf '%s' "$ta" | jq -r '.id'); bid=$(printf '%s' "$tb" | jq -r '.id')
  if [ "$aid" \< "$bid" ]; then lo="$aid"; hi="$bid"; else lo="$bid"; hi="$aid"; fi
  key=$(scenario_key_of "$tags")
  req DELETE "pair_flags?a_id=eq.$lo&b_id=eq.$hi&scenario_key=eq.$(urlenc "$key")&domain_id=eq.$DOMAIN" >/dev/null
  jq -n --arg d "$DOMAIN" --arg k "$key" --arg an "$(printf '%s' "$ta" | jq -r '.name')" --arg bn "$(printf '%s' "$tb" | jq -r '.name')" \
    '{domain:$d, scenario:$k, cleared:{a:$an,b:$bn}, tip:"这一对恢复等概率抽取"}'
}

# ============================================================================
# 统计
# ============================================================================
cmd_leaderboard() {
  resolve_domain
  local tags="" limit="20" sort="rating" exact="false"
  while [ $# -gt 0 ]; do
    case "$1" in
      --tag|--tags) tags="$2"; shift 2 ;;
      --limit) limit="$2"; shift 2 ;;
      --sort) sort="$2"; shift 2 ;;
      --exact) exact="true"; shift ;;
      *) die "leaderboard 未知参数: $1" ;;
    esac
  done
  if [ -z "$tags" ]; then
    req GET "technique_rating_stats?select=*&domain_id=eq.$DOMAIN&order=overall_rating.desc&limit=$limit" | jq --arg d "$DOMAIN" \
      '{domain:$d, scope:"整个知识库（跨场景场次加权）", leaderboard:(to_entries|map(
        {rank:(.key+1), technique_id:.value.technique_id, technique_name:.value.technique_name,
         is_active:.value.technique_is_active, rating:.value.overall_rating, battles:.value.battles,
         wins:.value.wins, losses:.value.losses, win_rate:.value.win_rate}))}'
    return
  fi
  local key names rows
  key=$(scenario_key_of "$tags")
  names=$(req GET "techniques?select=id,name&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.name})|from_entries')
  if [ "$exact" = "true" ]; then
    rows=$(req GET "leaderboard?select=*&domain_id=eq.$DOMAIN&scenario_key=eq.$(urlenc "$key")" \
      | jq 'map({technique_id, technique_name, is_active:.technique_is_active, rating, battles, wins, losses, last_battle_at})')
  else
    rows=$(fetch_board "$key" "$(tags_csv_of "$tags")" \
      | jq --argjson n "$names" 'to_entries|map(.value + {technique_id:.key, technique_name:($n[.key]//"（已删）")})')
  fi
  rows=$(printf '%s' "$rows" | jq --arg s "$sort" '
    sort_by([ (if $s=="win_rate" then -(if .battles>0 then (.wins/.battles) else 0 end)
               elif $s=="battles" then -.battles else -.rating end), -.battles, -.wins ])
    | to_entries | map(.value + {rank:(.key+1)})')
  rows=$(printf '%s' "$rows" | jq --argjson l "$limit" '.[:$l] | map({rank, technique_id, technique_name,
    is_active:(.is_active // true), rating, battles, wins, losses,
    win_rate:(if .battles>0 then ((.wins*10000/.battles|round)/10000) else 0 end), last_battle_at})')
  local labels
  labels=$(req GET "tags?select=id,label&domain_id=eq.$DOMAIN" | jq -r --arg k "$key" 'map({key:.id,value:.label})|from_entries as $m | [$k|split("+")[]|($m[.]//.)] | join(" · ")')
  jq -n --arg d "$DOMAIN" --arg k "$key" --arg l "$labels" --argjson r "$rows" \
    --arg sc "$([ "$exact" = "true" ] && echo 精确场景 || echo '包含更细场景（场次加权合并）')" \
    '{domain:$d, scenario:{key:$k, labels:$l}, scope:$sc, leaderboard:$r}'
}

cmd_stats() {
  resolve_domain
  local tags=""
  while [ $# -gt 0 ]; do
    case "$1" in --tag|--tags) tags="$2"; shift 2 ;; *) die "stats 未知参数: $1" ;; esac
  done
  local rows names key=""
  [ -n "$tags" ] && key=$(scenario_key_of "$tags")
  rows=$(req GET "scenario_stats?select=*&domain_id=eq.$DOMAIN&order=last_battle_on.desc.nullslast,battles.desc")
  names=$(req GET "tags?select=id,label&domain_id=eq.$DOMAIN" | jq 'map({key:.id,value:.label})|from_entries')
  jq -n --arg d "$DOMAIN" --argjson r "$rows" --argjson m "$names" --arg k "$key" \
    '(if $k=="" then [] else [$k|split("+")[]] end) as $want
     | {domain:$d, total_battles:($r|map(.battles)|add//0),
        scenarios:($r|map(select(($want|length)==0 or ([$want[] as $w | select((.tag_ids|index($w))==null)]|length==0)))
          |map({scenario_key, labels:([.scenario_key|split("+")[]|($m[.]//.)]|join(" · ")),
                tag_ids, battles, techniques:.technique_count, last_battle_on}))}'
}

cmd_battles() {
  resolve_domain
  local tech="" limit="20" tags=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --technique) tech="$2"; shift 2 ;;
      --limit) limit="$2"; shift 2 ;;
      --tag|--tags) tags="$2"; shift 2 ;;
      *) die "battles 未知参数: $1" ;;
    esac
  done
  local path="battles?select=*,a:a_id(id,name),b:b_id(id,name)&domain_id=eq.$DOMAIN&order=occurred_on.desc,created_at.desc&limit=$limit"
  if [ -n "$tech" ]; then
    local tid; tid=$(resolve_technique "$tech" | jq -r '.id')
    path="$path&or=(a_id.eq.$tid,b_id.eq.$tid)"
  fi
  [ -n "$tags" ] && path="$path&scenario_key=eq.$(urlenc "$(scenario_key_of "$tags")")"
  req GET "$path" | jq --arg d "$DOMAIN" '{domain:$d, count:length, battles:.}'
}

cmd_battle_delete() {
  resolve_domain
  local id="" yes="false"
  for a in "$@"; do case "$a" in --yes) yes="true" ;; *) id="$a" ;; esac; done
  [ -n "$id" ] || die "必填: <battle uuid>（用 saa battles 查）"
  local rows; rows=$(req GET "battles?select=*,a:a_id(id,name),b:b_id(id,name)&id=eq.$id")
  [ "$(printf '%s' "$rows" | jq 'length')" = "1" ] || die "对战不存在：$id"
  [ "$(printf '%s' "$rows" | jq -r '.[0].domain_id')" = "$DOMAIN" ] || die "该对战不属于 $DOMAIN"
  if [ "$yes" != "true" ]; then
    printf '%s' "$rows" | jq '{dry_run:true, would_delete:.[0], tip:"确认后加 --yes（会触发该场景积分全量重算）"}'
    return
  fi
  req DELETE "battles?id=eq.$id" >/dev/null
  printf '%s' "$rows" | jq '{deleted:.[0], tip:"该「域 × 场景」积分已由触发器重放"}'
}

cmd_battle_result() {
  resolve_domain
  local id="" winner="" yes="false"
  while [ $# -gt 0 ]; do
    case "$1" in
      --winner) winner="$2"; shift 2 ;;
      --yes) yes="true"; shift ;;
      *) id="$1"; shift ;;
    esac
  done
  [ -n "$id" ] || die "必填: <battle uuid>"
  case "$winner" in a|b) ;; *) die "--winner 只能是 a 或 b" ;; esac
  local rows; rows=$(req GET "battles?select=*&id=eq.$id")
  [ "$(printf '%s' "$rows" | jq 'length')" = "1" ] || die "对战不存在：$id"
  [ "$(printf '%s' "$rows" | jq -r '.[0].domain_id')" = "$DOMAIN" ] || die "该对战不属于 $DOMAIN"
  if [ "$(printf '%s' "$rows" | jq -r '.[0].result')" = "$winner" ]; then
    printf '%s' "$rows" | jq '{unchanged:.[0]}'; return
  fi
  if [ "$yes" != "true" ]; then
    printf '%s' "$rows" | jq --arg w "$winner" '{dry_run:true, before:.[0], would_set_result:$w, tip:"确认后加 --yes"}'
    return
  fi
  local after; after=$(req PATCH "battles?id=eq.$id" "{\"result\":\"$winner\"}")
  jq -n --argjson b "$rows" --argjson a "$after" '{before:$b[0], after:$a[0], tip:"积分已由触发器重算"}'
}

# ============================================================================
# 运维
# ============================================================================
cmd_export() {
  local out_file=""
  while [ $# -gt 0 ]; do
    case "$1" in --out) out_file="$2"; shift 2 ;; *) die "export 未知参数: $1" ;; esac
  done
  local result counts='{}' table order rows
  result=$(jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{format:"skillarena",version:4,exportedAt:$ts}')
  for spec in "domains:id" "tags:id" "techniques:id" "technique_parts:parent_id,child_id" "battles:id" "excluded_combos:created_at" "pair_flags:last_skip_at"; do
    table="${spec%%:*}"; order="${spec#*:}"
    rows=$(req GET "$table?select=*&order=$order&limit=10000")
    result=$(printf '%s' "$result" | jq --arg t "$table" --argjson r "$rows" '.[$t]=$r')
    counts=$(printf '%s' "$counts" | jq --arg t "$table" --argjson n "$(printf '%s' "$rows" | jq 'length')" '.[$t]=$n')
  done
  if [ -n "$out_file" ]; then
    printf '%s\n' "$result" > "$out_file"
    jq -n --arg w "$out_file" --argjson c "$counts" '{written:$w, counts:$c}'
  else
    printf '%s\n' "$result"
  fi
}

cmd_import() {
  local file="${1:-}" yes="${2:-}"
  [ -n "$file" ] || die "必填: <file.json>"
  [ -f "$file" ] || die "文件不存在：$file"
  [ "$yes" = "--yes" ] || die "导入会写入线上库，需要 --yes"
  local table conflict rows rc
  for spec in "domains:id" "tags:id" "techniques:id" "technique_parts:parent_id,child_id" "battles:id" "excluded_combos:technique_id,scenario_key" "pair_flags:domain_id,a_id,b_id,scenario_key"; do
    table="${spec%%:*}"; conflict="${spec#*:}"
    rows=$(jq -c --arg t "$table" '.[$t] // []' "$file")
    [ "$(printf '%s' "$rows" | jq 'length')" -gt 0 ] || continue
    rc=$(curl -g -sS -o /dev/null -w '%{http_code}' -X POST "$SAA_URL/$table?on_conflict=$conflict" \
      -H "apikey: $APIKEY" -H "Authorization: Bearer $SAA_KEY" -H "Content-Type: application/json" \
      -H "Prefer: return=minimal,resolution=merge-duplicates" --data "$rows")
    [ "$rc" -lt 400 ] || die "导入 $table 失败（HTTP $rc）"
    note "$table: $(printf '%s' "$rows" | jq 'length') 行"
  done
  echo '{"imported":true,"tip":"评分由触发器按 battles 重放，无需导入 ratings"}'
}

cmd_check() {
  local deep="false" write="false"
  while [ $# -gt 0 ]; do
    case "$1" in --deep) deep="true"; shift ;; --write) write="true"; shift ;; *) die "check 未知参数: $1" ;; esac
  done
  [ "$write" = "true" ] && note "bash 引擎不支持写入自检；有 Node 时用：saa check --deep --write"
  resolve_domain
  local checks='[]' failed=0 cname cpath ok
  add_check() {
    cname="$1"; cpath="$2"; ok=false
    if try_req "$cpath"; then ok=true; else failed=$((failed+1)); fi
    checks=$(printf '%s' "$checks" | jq --arg n "$cname" --argjson ok "$ok" --arg d "$(printf '%s' "${RESP:-}" | head -c 300)" \
      '. + [{check:$n, ok:$ok, detail:$d}]')
  }
  add_check "连接 / 视图 domain_stats" "domain_stats?select=domain_id&limit=1"
  add_check "标签 tags" "tags?select=id&domain_id=eq.$DOMAIN&limit=1"
  add_check "技巧 techniques" "techniques?select=id,image_url&domain_id=eq.$DOMAIN&limit=1"
  add_check "排行榜 leaderboard" "leaderboard?select=technique_id&limit=1"
  add_check "对战 battles" "battles?select=id&domain_id=eq.$DOMAIN&limit=1"
  add_check "避让 pair_flags" "pair_flags?select=a_id&limit=1"
  add_check "历史排除 excluded_combos" "excluded_combos?select=technique_id&limit=1"
  add_check "组合技 technique_parts" "technique_parts?select=parent_id&limit=1"
  local rpc_ok=true rpc_code
  rpc_code=$(curl -g -sS -o /dev/null -w '%{http_code}' -X POST "$SAA_URL/rpc/arena_bump_pair_flag" \
    -H "apikey: $APIKEY" -H "Authorization: Bearer $SAA_KEY" -H "Content-Type: application/json" \
    --data '{"p_a":null,"p_b":null,"p_scenario_key":""}' 2>/dev/null || echo 000)
  case "$rpc_code" in 400|409|422) rpc_ok=true ;; *) rpc_ok=false ;; esac
  [ "$rpc_ok" = "true" ] || failed=$((failed+1))
  checks=$(printf '%s' "$checks" | jq --argjson ok "$rpc_ok" '. + [{check:"RPC arena_bump_pair_flag（空参探针，不写数据）", ok:$ok, detail:"空参必须被拒绝"}]')
  local active; active=$(req GET "domains?select=id&is_active=eq.true" | jq 'length')
  printf '%s' "$checks" | jq --arg d "$DOMAIN" --arg u "$SAA_URL" --arg s "$KEY_SOURCE" --arg r "$KEY_ROLE" \
    --argjson n "$active" --argjson f "$failed" --arg deep "$deep" \
    '{ok:($f==0), version:"2.0.2", engine:"bash", url:$u, domain:$d,
      key:{source:$s, role:$r}, active_domains:$n, checks:., deep:($deep=="true")}'
  [ "$failed" -eq 0 ] || exit 1
}

cmd_whoami() {
  local nodev; nodev=$(node -v 2>/dev/null || echo "未安装")
  jq -n --arg u "$SAA_URL" --arg s "$KEY_SOURCE" --arg r "$KEY_ROLE" \
    --arg d "${SAA_DOMAIN:-（未指定）}" --arg st "$STATE_FILE" --arg nv "$nodev" \
    --arg ap "${ANON_SOURCE:-same-as-key}" \
    '{version:"2.0.2", engine:"bash", node:$nv, url:$u,
      key:{source:$s, role:$r, apikey_source:$ap, auto_refresh:(($r=="authenticated") and ($ap!="same-as-key"))},
      domain:$d, state_file:$st, writable:($r=="service_role" or $r=="secret-key" or $r=="authenticated")}'
}

# saa handoff <交接码>：把网页给的一次性交接码换成一条独立 AI 会话（不依赖已有 key）
cmd_handoff() {
  local hash="${1:-}"
  [ -n "$hash" ] || die "缺少交接码。用法：saa handoff <交接码>（网页「交给你的 AI」的复制内容里有）"
  local anon="${SAA_ANON_KEY:-}" body tmp rc at rt reason expires_in role
  if [ -z "$anon" ] && [ -f "$ANON_FILE" ]; then anon="$(tr -d ' \n\r' < "$ANON_FILE")"; fi
  [ -n "$anon" ] || die "缺少网关 key（apikey）：请确认网页复制内容里的 ~/.saa/anon 已写入，或 export SAA_ANON_KEY=<publishable key>"
  body=$(jq -cn --arg h "$hash" '{type:"magiclink", token_hash:$h}')
  tmp="$(mktemp)"
  rc=$(curl -sS -o "$tmp" -w '%{http_code}' -X POST "$PROJECT_URL/auth/v1/verify" \
    -H "apikey: $anon" -H "Content-Type: application/json" --data "$body" 2>/dev/null || echo 000)
  at=$(jq -r '.access_token // empty' "$tmp" 2>/dev/null || true)
  rt=$(jq -r '.refresh_token // empty' "$tmp" 2>/dev/null || true)
  expires_in=$(jq -r '.expires_in // 3600' "$tmp" 2>/dev/null || echo 3600)
  reason=$(jq -r '.msg // .error_description // .message // .error // empty' "$tmp" 2>/dev/null || true)
  rm -f "$tmp"
  if [ "$rc" != "200" ] || [ -z "$at" ] || [ -z "$rt" ]; then
    die "交接码兑换失败：${reason:-HTTP $rc}。交接码只能用一次且有有效期；请重新点网页上的「交给你的 AI」复制一份新的"
  fi
  printf '%s\n' "$PROJECT_URL" | write_secret_file "$HOME/.saa/url"
  printf '%s' "$anon" | write_secret_file "$ANON_FILE"
  printf '%s' "$at" | write_secret_file "$HOME/.saa/key"
  printf '%s' "$rt" | write_secret_file "$REFRESH_FILE"
  role=$(role_of_key "$at")
  jq -n --arg role "$role" --argjson exp "${expires_in:-3600}" \
    '{ok:true, role:$role, expires_in:$exp, auto_refresh:true,
      saved:["~/.saa/url","~/.saa/anon","~/.saa/key","~/.saa/refresh"],
      tip:"已保存独立 AI 会话；access token 快过期或遇 401 会自动续期，不用再回网页复制"}'
}

# ============================================================================
# 入口
# ============================================================================
[ $# -ge 1 ] || { echo "用法: saa <命令> [参数]；命令清单见 bash saa.sh help" >&2; exit 1; }
CMD="$1"; shift

# 全局 --domain 摘出来（所有域内命令通用，与 Node 版一致）
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) OPT_DOMAIN="${2:-}"; shift 2 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
if [ ${#ARGS[@]} -gt 0 ]; then set -- "${ARGS[@]}"; else set --; fi

print_help() {
  cat <<'HELP'
saa 2.0.2 (bash 引擎: curl + jq) — Skill Arena 竞技场 Agent CLI

用法: saa <命令> [参数]      输出一律 JSON；全局 --domain X 对所有域内命令生效

知识库  domains | domain-add --name "示例知识库" [--id demo] [--emoji] [--desc] [--tag "标签A@维度"]
        domain-edit [--name] [--emoji] [--desc] [--sort N] [--active true|false]
        domain-delete --yes             删除整个知识库（归档请用 --active false）
标签    tags [--usage] | tag-add --label "标签A" [--id tag_a] [--grp 维度] [--order N] [--aliases a,b]
        tag-edit --id tag_a [--label] [--grp] [--order] [--aliases] | tag-delete --id tag_a --yes
技巧    techniques [关键词] [--tag id,id] [--all] [--limit N] | tech-get <uuid|名称>
        tech-add --name "收下巴" [--detail] [--problem] [--source] [--note] [--tag id,id]
        tech-edit <uuid|名称> [同字段] [--image-url URL] | tech-archive / tech-restore <uuid|名称>
        tech-delete <uuid|名称> --yes
图片    image-upload <file> --technique <uuid|名称>      传图到公开桶并写 techniques.image_url
        image-upload <file> --domain-cover [--domain X]  知识库封面写 domains.image_url
        image-clear --technique <uuid|名称> | --domain-cover [--keep-object]
        桶 skill-arena：public 读，≤5 MB，只收 webp/jpeg/png/gif
对战    pair [--tag id,id] [--mode high|recent] [--exclude uuid] [--no-state]
        vote --a <id> --b <id> --winner a|b --tag id,id [--date] [--note]
        skip --a <id> --b <id> --tag id,id            记「比不出/都不行」（只降权，不动积分）
        avoid [--tag id,id] | avoid-clear --a <id> --b <id> --tag id,id
        battle-delete <uuid> --yes | battle-result <uuid> --winner a|b --yes
统计    leaderboard [--tag id,id] [--limit N] [--sort rating|win_rate|battles] [--exact]
        stats [--tag id,id] | battles [--technique <id>] [--tag id,id] [--limit N]
运维    check [--deep] | whoami | handoff <交接码> | export [--out file.json] | import <file.json> --yes

配置: SAA_URL · SAA_KEY · SAA_ANON_KEY · SAA_DOMAIN · SAA_STATE
密钥来源: env SAA_KEY → cred skill-arena.service_role → ~/.saa/key → ./.saa-key
自动续期: ~/.saa/refresh + ~/.saa/anon（authenticated 角色时自动刷新 access token，不用回网页重抄）
HELP
}

case "$CMD" in
  --version|version) echo '{"version":"2.0.2","engine":"bash"}'; exit 0 ;;
  --engine) echo "engine=bash (curl+jq)"; exit 0 ;;
  help|-h|--help) print_help; exit 0 ;;
  handoff) need_jq; cmd_handoff "$@"; exit 0 ;;
esac

need_jq; load_key
maybe_refresh_token

# 写命令先验角色：拿到 anon key 时给可执行的解释，而不是让 RLS 报 403
case "$CMD" in
  domain-add|domain-edit|domain-delete|tag-add|tag-edit|tag-delete|tech-add|tech-edit|tech-archive|tech-restore|tech-delete|\
  image-upload|image-clear|vote|skip|avoid-clear|battle-delete|battle-result|import) require_write_role ;;
esac

case "$CMD" in
  domains) cmd_domains ;;
  domain-add) cmd_domain_add "$@" ;;
  domain-edit) cmd_domain_edit "$@" ;;
  domain-delete) cmd_domain_delete "$@" ;;
  tags) cmd_tags "$@" ;;
  tag-add) cmd_tag_add "$@" ;;
  tag-edit) cmd_tag_edit "$@" ;;
  tag-delete) cmd_tag_delete "$@" ;;
  techniques) cmd_techniques "$@" ;;
  tech-get) cmd_tech_get "$@" ;;
  tech-add) cmd_tech_add "$@" ;;
  tech-edit) cmd_tech_edit "$@" ;;
  tech-archive) cmd_tech_active false "$@" ;;
  tech-restore) cmd_tech_active true "$@" ;;
  tech-delete) cmd_tech_delete "$@" ;;
  image-upload) cmd_image_upload "$@" ;;
  image-clear) cmd_image_clear "$@" ;;
  pair) cmd_pair "$@" ;;
  vote) cmd_vote "$@" ;;
  skip) cmd_skip "$@" ;;
  avoid) cmd_avoid "$@" ;;
  avoid-clear) cmd_avoid_clear "$@" ;;
  leaderboard) cmd_leaderboard "$@" ;;
  stats) cmd_stats "$@" ;;
  battles) cmd_battles "$@" ;;
  battle-delete) cmd_battle_delete "$@" ;;
  battle-result) cmd_battle_result "$@" ;;
  export) cmd_export "$@" ;;
  import) cmd_import "$@" ;;
  check) cmd_check "$@" ;;
  whoami) cmd_whoami ;;
  *) die "未知命令: $CMD（bash saa.sh help 看清单）" ;;
esac
