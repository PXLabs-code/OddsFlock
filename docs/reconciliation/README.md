# OddsFlock 独立收益核算交付索引

**12 月 29 日复核**　[生产预热、公开快照和事故窗口复算](incident-recovery-20261229.md)记录新增证据及其限制。事故结论仍为 D，公开参考榜与独立收益分开处理。

**2026-12-29 公开数据复查**　恢复前的结果见[八期生产观察、事故钱包与验收单](../incidents/2026-12-29-public-cache.md)、[逐期核对工具](public-recovery.md)和[可离线复核的证据摘录](evidence/public-cache-20261229.json)。观测期间八个当前键均未推进。补回了事故月榜的展示精度及两条完整买入记录，独立结论为 D。

**2026-12-29 运行复核**　该次复核基于 Sites 42。独立收益和真实钱包发布门槛未满足。查看[本轮验收与限制](../incidents/2026-12-29-reconciliation-ops.md)、[脱敏结果](evidence/operations-20261229.json)。

| 需要检查的事项 | 本轮入口 |
| --- | --- |
| 首页、脚本、来源、参考与独立榜 | [公开站访客核查](public-acceptance.md)与[缓存时效及预热](warmup.md) |
| 事故钱包的买入、区块与现金 | [双向补采](capture.md)、[双节点核对](incident-cash.md)与[原件缺口](xtx.md)、[三条代币编号](position-ids.md) |
| 撤销与库间一致性 | [投影恢复](dispatch.md)与[D1 离线复核](restore.md) |
| 模拟计划是否已经跟随 | [保存、等待和已成交的区别](../discovery.md) |

**2026-12-29 发布更新**　用户追加公开发布要求后，代码已合并到 main 并部署为 [Sites 42](../incidents/2026-12-29-independent-public.md)。公开版保留未验证标识，不导入核算样本或订单。真实钱包登录与收益推广仍阻断。下文记录 2026-12-28 初次交付时的状态和验收门槛。

**首次发布决定为阻断。** 基线 `a668fe9a98f5b6a3ee3df449af98423b04b9fcbb`，工作分支 `audit/independent-wallet-pnl`。本地代码、追加迁移、复算脚本、测试与审计记录保留在工作区。没有发布提交、远端推送、正式迁移、实盘操作或付费资源。

**先读[专项审计](xtx.md)。** xtxpleasecallme 的月榜曾显示约 +411.93 万美元。公开索引也能找到相同整数展示。仍无法取得该窗口逐笔原件及完整链上、历史估值和独立核对证据。结论为 **D，公开数据不足**。实际交易利润、经济净收益和可靠的有限上下界均无法确定。该月不准入可信双榜或推荐跟单。没有依据认定该用户违规。

**已证实的程序问题**　相同展示字段不能唯一识别真实成交。旧版在最小复现中将三行变成两行并扩大成本标疑。候选版保留观察重数，以实际收付和订单证据判断能否逐笔使用。压力样本复现相同规模的碰撞，仅能说明程序行为。月榜来自官方字段，不能用这处展示错误直接解释月榜金额。

## 六个阶段的验收决定

| 阶段 | 完成范围 | 结论及下一门槛 |
| --- | --- | --- |
| 1　事故钱包 | 已复核能获得的资料，修复并复现具体代码错误。完成 38 项清单和 14 问。另核对同地址窗口外三笔公开日志摘录 | **真实回归阻断**。缺旧核查分支、提交、14 件材料及双向原页、完整区块与对价。无法证明历史 381 行、5,385 项或成本差 |
| 2　引擎 | 合成确定样本、异常、财务恒等式、证据链、接口及恢复有隔离结果，真实缺证案例被正确拒绝 | 本地确定性部分通过。实际来源、完整端到端、独立复核仍缺，未获推广确认 |
| 3　代表性钱包 | 已定义 16 类及重叠分层、反例和留样策略 | 未开始真实扩样。须先补齐阶段 1、2 |
| 4　全部候选 | 用合成千户验证完整性门槛、双榜及撤销，另测四周期读取 | 未开始真实扩算。需样本通过，再逐期与旧版并行，禁止直写正式数据 |
| 5　性能及安全 | 仅提前做隔离回归、容量测量、失败恢复及安全检查 | 原版 QA、真实数据、线上性能、正式来源和设备阻断，不能认定已完成正式验收 |
| 6　正式发布 | 已保存本地构建摘要、迁移及回退方案 | 未合并、未提交、未推送、未发布。没有新公网版本可核验 |

## 25 项交付物

| 编号 | 内容与入口 |
| --- | --- |
| 01 | [完整代码审查及 P0–P3 复现、修复、结果](review.md) |
| 02 | [事故根因、资金影响与最小复现](incident.md) |
| 03 | [独立核算体系与设计约束](architecture.md) |
| 04 | [A/B/C/D 来源、字段字典及合约候选](sources.md) |
| 05 | [链上流水和多腿分录](accounting.md#二-从链上事实到账本分录) |
| 06 | [历史库存及断点](accounting.md#三-历史持仓与成本)和[证明校验](../../scripts/reconciliation/review.ts) |
| 07 | [成本批及移动均价](accounting.md#三-历史持仓与成本)和[成本实现](../../src/features/reconciliation/inventory.ts) |
| 08 | [跨钱包归因、合并和五种成本](accounting.md#四-跨钱包资产与五种成本) |
| 09 | [历史报价、兑付权及实际覆盖](accounting.md#五-历史估值与覆盖) |
| 10 | [净资产、持仓、现金、官方对照及买入成交额收益率](accounting.md#六-四路复算与收益率) |
| 11 | [九类可信度、逐指标状态](accounting.md#七-状态异常和准入) |
| 12 | [异常筛查及可信双榜](accounting.md#风险登记和排名)和[排名实现](../../src/features/reconciliation/ranking.ts) |
| 13 | [xtxpleasecallme 专项收益审计](xtx.md)和[现状门禁输出](evidence/xtx-gate.json) |
| 14 | [真实样本覆盖与扩样条件](samples.md)和[三笔对账输出](evidence/explorer.json) |
| 15 | [已修复问题清单](review.md#已修复与未解决清单) |
| 16 | [未解决问题清单](review.md#已修复与未解决清单)和[专项缺件](xtx.md#重开核查) |
| 17 | [自动化测试、失败及替代范围](testing.md)和[机器可读统计](evidence/tests.json) |
| 18 | [精度与资金守恒](testing.md#一-会计结果和原始证据)和[随机路径](../../tests/unit/reconciliation-properties.test.ts) |
| 19 | [性能测试](testing.md)和[冷、热、并发、弱网及大账户实测](evidence/performance.json) |
| 20 | [安全审查](security.md) |
| 21 | [数据库映射、备份和恢复](operations.md#六-迁移备份与恢复)、[迁移](../../drizzle/0006_reconciliation.sql)和[备份工具](../../scripts/reconciliation/backup.mjs) |
| 22 | [后台运行方案](operations.md)和[任务执行代码](../../scripts/reconciliation/jobs.ts) |
| 23 | [API、节点、存储及月成本假设](operations.md#七-资源和费用) |
| 24 | [钱包登录验收、发布决定与回退](acceptance.md) |
| 25 | [复现命令](operations.md#一-可直接复现的离线流程)、[命令行](../../scripts/reconciliation/cli.ts)、[测试数据构造](../../tests/unit/reconciliation-bundle.ts)和[独立进程回归](../../tests/audit/reconciliation-cli.mjs) |

## 证据使用

[公开网页记录](evidence/public-read.json)是带出处的观察摘要。[上游版本](evidence/upstreams.json)记录对应源码、SDK 与摘要，不能证明历史链上版本。[测试统计](evidence/tests.json)和[性能记录](evidence/performance.json)是脱敏本地结果。按[操作说明](operations.md)可离线复核，亦可在取得来源授权和原始材料后另建证据库重算。任何本地演练均不改变事故钱包的真实回归状态。
