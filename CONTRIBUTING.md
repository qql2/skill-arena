# 参与贡献

## 提 PR 的流程

1. fork → 在分支上改 → 提 PR
2. 维护者把你的补丁合入上游开发仓，随下一次发布带到本仓
3. 本仓的 PR 会被关闭，并告知它进了哪次发布

## 代码约定

- Node ≥ 22；`npm ci && npm run dev` 起本地
- 移动端按 390 宽自测；交付前用真浏览器把关键流程走一遍
- 风格交给 `npm run lint` / `npm run format`，别在补丁里夹带无关格式化
- 提交信息写清「为什么」，改动尽量小、能单独回滚
- 数据层改动要跑 `npm run check-db`；AI 通道改动要跑 `npm run check-agent`

## 许可

贡献即同意以 [AGPL-3.0](LICENSE) 授权。
