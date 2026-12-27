#!/usr/bin/env bash
# Cloudflare Pages 构建状态检查
# 用法：bash scripts/cf-status.sh
# 依赖：.env 里的 CF_API_TOKEN（权限：Account → Cloudflare Pages → Read）+ CF_ACCOUNT_ID
#       CF_PAGES_PROJECT 可选，不填则列出账号下所有项目并检查第一个
# token 只放 .env（已 gitignore），不进代码、不进日志
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env ]; then set -a; source .env; set +a; fi
: "${CF_API_TOKEN:?缺 CF_API_TOKEN：Cloudflare 面板 → My Profile → API Tokens → 创建（权限 Account/Cloudflare Pages/Read），写入 .env}"
: "${CF_ACCOUNT_ID:?缺 CF_ACCOUNT_ID：Dashboard 任一页面右侧 / Pages 项目概览页，写入 .env}"

API="https://api.cloudflare.com/client/v4"
AUTH=(-H "Authorization: Bearer $CF_API_TOKEN")

PROJECT="${CF_PAGES_PROJECT:-}"
if [ -z "$PROJECT" ]; then
  echo "未设置 CF_PAGES_PROJECT，账号下的 Pages 项目："
  curl -sf "${AUTH[@]}" "$API/accounts/$CF_ACCOUNT_ID/pages/projects" \
    | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);if(!j.success){console.error("API错误:",JSON.stringify(j.errors));process.exit(1)};console.log(j.result.map(p=>"  - "+p.name).join("\n"))})'
  exit 0
fi

# 最近 5 次部署概览 + 失败时的构建日志摘录
curl -sf "${AUTH[@]}" "$API/accounts/$CF_ACCOUNT_ID/pages/projects/$PROJECT/deployments?per_page=5" \
  | node -e '
let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
  const j=JSON.parse(d);if(!j.success){console.error("API错误:",JSON.stringify(j.errors));process.exit(1)}
  const list=j.result.map(dep=>{
    const s=dep.latest_stage||{};const m=dep.deployment_trigger?.metadata||{};
    return {uuid:dep.id,status:s.status,branch:m.branch,env:dep.environment,
      commit:(m.commit_hash||"").slice(0,7),msg:(m.commit_message||"").split("\n")[0].slice(0,70),
      time:(s.ended_at||s.started_at||dep.created_on||"").replace("T"," ").slice(0,19)};
  });
  for(const x of list){
    const icon=x.status==="success"?"✅":x.status==="failure"?"❌":x.status==="active"?"🔄":"⏳";
    console.log(`${icon} [${x.env}] ${x.status}  ${x.commit||"-"} ${x.msg}`);
    console.log(`    ${x.branch} · ${x.time}`);
  }
  const last=list[0];
  if(last&&last.status!=="success"&&last.status!=="active") console.log("\nUUID_FOR_LOGS="+last.uuid);
})' | tee /tmp/cf-dep.out

# 最新一次失败 → 拉构建日志里的错误行
if rg -q "UUID_FOR_LOGS=" /tmp/cf-dep.out 2>/dev/null; then
  UUID=$(rg -o "UUID_FOR_LOGS=(\S+)" -r '$1' /tmp/cf-dep.out)
  echo ""
  echo "=== 最新部署失败，构建日志摘录（错误行） ==="
  curl -sf "${AUTH[@]}" "$API/accounts/$CF_ACCOUNT_ID/pages/projects/$PROJECT/deployments/$UUID/history/logs" \
    | node -e '
let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
  const j=JSON.parse(d);if(!j.success){console.error("日志拉取失败:",JSON.stringify(j.errors));process.exit(0)}
  const lines=(j.result?.data||[]).map(l=>l.line);
  const hits=lines.filter(l=>/error|failed|✖|FATAL|Command failed|Exit code/i.test(l));
  console.log((hits.length?hits:lines.slice(-15)).slice(-30).join("\n"));
})'
fi
