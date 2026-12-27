## OddsFlock 开发和发布前必读

开始前阅读 [开发注意事项](docs/development-notes.md)。先检查已知安全事故和用户首次进入的关键路径，再检查下游业务。涉及钱包或发布时，逐项填写[钱包登录验收单](docs/wallet-release-checklist.md)，分别汇报模拟、接口、真实扩展和移动真机结果。

真实钱包报告危险时停止连接与签名，不引导用户绕过保护。缺少正式域名的真实钱包验证、必测项跳过或告警未解除时，明确报告阻断。不要据此宣布登录可用。参考 [AUTH-01 复盘](docs/incidents/2026-12-27-wallet-login.md)。

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
