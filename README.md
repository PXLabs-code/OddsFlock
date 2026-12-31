# OddsFlock

查看 Polymarket 钱包和 Olas Agent 的公开业绩、逐笔成交和持仓，用虚拟资金模拟跟单。账户使用独立邮箱验证码。项目不接入真实钱包，不签名或发起真实交易。

## 核算与发布状态

[公开站](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/)将公开参考收益与独立核验分开呈现。事故钱包的证据仍不足以确认收益，真实钱包登录保持关闭。详见[生产预热与事故复核](docs/reconciliation/incident-recovery-20261229.md)、[独立核算交付索引](docs/reconciliation/README.md)和[发布验收记录](docs/wallet-release-checklist.md)。

## Mac 本地跟单观察

[部署和验收说明](docs/mac-follow.md)提供 100 户、10 组、30 天的独立本地账本。用真实公开成交和站内虚拟资金，前台运行，无需浏览器访问。核验订单只有经独立审核发布后才可消费。上轮公开站测试已到期，[中断快照](docs/reconciliation/unattended-20261229.md)单独保留。

## 开发

先读[开发注意事项](docs/development-notes.md)和[本地环境说明](docs/docker.md)。在项目根目录运行 `docker compose up --build --watch dev`，访问 [本机首页](http://127.0.0.1:3000/)。HTTP 预览使用浏览器本机记录。服务端账户、后台模拟与持久化需要 Worker 和 D1，或 [VPS 和 SQLite](docs/vps.md)。发信见 [Google Apps Script 设置](docs/google-mail.md)。

## 目录和责任

| 位置 | 内容 |
| --- | --- |
| `src/app` | 首页、布局和本地公开查询入口 |
| `src/features/dashboard` | 导航、页面状态、浏览器本机记录和样式 |
| `src/features/leaderboard` | 榜单、周期计算、快照和查询 API |
| `src/features/trading` | 钱包与 Agent 详情、交易匹配、已结算及未结算筛选 |
| `src/features/copy-trading` | 服务端策略、仓位和报价执行，以及本机模拟 |
| `src/features/portfolio` | 统一模拟账户、收藏、历史记录、后台调度和提醒 |
| `src/features/auth` | 邮箱登录弹窗、验证码校验及会话 |
| `src/services` | 市场数据、限流、缓存、邮件适配 |
| `src/components`、`src/lib`、`src/types` | 共享界面、金额和指标算法、领域模型 |
| `src/database`、`drizzle` | 数据库接口及只追加的 SQL 迁移 |
| `worker`、`scripts` | 同源路由、静态构建、打包、VPS、定时脚本与发信脚本 |
| `tests/unit`、`tests/e2e`、`tests/integration` | 单元、浏览器、Worker 与数据库回归 |

[业务与数据口径](docs/discovery.md)区分本机模拟和服务器跟单。继续使用 `/api/v4/discover/`、`/api/paper/` 和 `/api/paper-clock/`，旧 `/v4/` 收藏链接跳转至首页。邮箱身份算法、会话 Cookie、`oddsflock.discovery.1` 和既有数据库表保持兼容。

## 验证

```sh
docker compose run --rm --build check
docker compose run --rm --build qa
docker compose run --rm --build qa node tests/audit/run.mjs --isolated
```

第一条检查 TypeScript、ESLint 和单元测试。第二条检查开发首屏、生产构建、三种浏览器、静态 Worker、安全边界、打包、D1、HTTPS 邮箱账户和旧库升级。测试容器断网，使用合成行情、模拟邮件和临时数据库。真实邮件、实际调度、正式域名和设备需在目标环境另行验收。

第三条运行[上线前专项](tests/audit/README.md)，验证缺页排除、快照回放、多来源跟单、会话隔离、故障恢复和合成账户迁移。钱包榜采用同一时间窗的公开买入成交额作分母，无法逐笔核对的地址不参与排名。详见[修复与复测报告](docs/incidents/2026-12-28-prelaunch-fixes.md)。真实站点的长期运行验收单独进行。

## 历史与回退

清理前的 [main 快照 da99f5e](https://github.com/PXLabs-code/OddsFlock/tree/da99f5e24b52bf4a9e685407b540224f2785f334) 同时保存在分支 `archive/legacy-prediction-market`。旧预测市场、合约、签名登录、SDK、登记和研究工具及对应文档可从该快照查阅。历史事故报告中的旧路径对应当时的提交。

代码归档不包含线上数据库、邮件密钥或用户设备记录。回退前先备份数据库并检查 schema 兼容性。使用合并提交的反向提交恢复代码，禁止用空库或旧库覆盖新记录。已应用的 0000–0005 迁移保留原字节，包含历史表，构建时验证哈希。跨域迁移按照 [VPS 说明](docs/vps.md) 重新建立会话。

[AUTH-01、AUTH-02](docs/BUGS.md) 尚未关闭。真实钱包登录保持阻断，详见[验收单](docs/wallet-release-checklist.md)。
