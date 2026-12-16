# 安全策略

## 报告漏洞

发现安全问题请**不要**开公开 issue，直接发邮件到 uuzSama001@foxmail.com，或使用 GitHub 的
[私密漏洞报告](https://github.com/qql2/skill-arena/security/advisories/new)。

请尽量包含：影响版本（页面左下角水印 `日期-短哈希` 或 `package.json` 的 version）、
复现步骤、影响范围（能读到谁的数据 / 能改什么）。

## 承诺

- 48 小时内回执，7 天内给出修复计划或说明不修的理由
- 修好后在 release notes 里致谢（除非你要求匿名）

## 范围

**在范围内**

- 租户越权：绕过 `app_can_read_domain` / `app_can_write_domain` 读到或改到别的工作区的数据
- 认证缺陷：邮箱确认、密码重置、会话固定、token 泄露路径
- 注入：PostgREST 查询拼接、SQL 注入、XSS
- 存储越权：拿到不属于自己的图片或签名地址
- 密钥泄露：仓库或构建产物里出现 `service_role` / `sbp_` / 部署 token

**不在范围内**

- 你自己部署实例的 misconfiguration（比如把 `service_role` 放进前端）
- 缺少某个安全响应头、缺少速率限制这类「加固建议」（欢迎提 issue，但不按漏洞处理）
- 依赖库自身已公开的 CVE，且我们没有可用的修复版本
- 社会工程、物理访问、DoS

## 已知取舍

- 单用户自托管模式（`db/security-postgrest.sql`）会关闭 RLS，**不能**用于多人实例
- AI 命令行通道默认用实例管理员密钥，只适用于「一个人一个实例」；共享实例应发各自账号的 token
