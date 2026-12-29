# 钱包收益、展示与模拟跟单代码审查

**结论**　保留独立分支。已复现一处静默丢行和标疑扩散。首页两个旧榜使用不同的官方数列，无法互为验证。新账本在证据齐全的隔离样本上可重算。指定月份还不能认定任何实际收益金额、上下界或收益率，也没有向正式站写入一个验证标签。

## 基线、方法与证据强度

审查起点为 `a668fe9a98f5b6a3ee3df449af98423b04b9fcbb`。起始工作分支和远端 main 同点。先查 AUTH-01/02、首次进入、来源限制与匿名入口，再沿展示、采集、计算、存储、调度和模拟账户追踪。经本地对象与引用、远端 heads、已见 PR 记录和 GitHub 提交查询，未找到 `audit/xtx-reconciliation` 和 `5dfceca`。因此不能给出该分支相对 main 的差异，不能推断本次修复与其相同。已复用现存事故记录、精度及账户测试。详情见[专项审计](xtx.md)。

下表按数据血缘定位，旧版指审查起点。文件名以 `src/features/` 为根，显式写出的 `src/`、`worker/`、`scripts/` 和 `tests/` 从仓库根找。名称为实际查阅的代码入口。风险项含可构造的失效条件，未声称全部在正式站发生。

| 业务 | 旧计算、范围和可用证据 | 本候选的边界 |
| --- | --- | --- |
| 收益额 | `src/services/markets/sources.ts wallets` 读取平台排行榜 pnl，按平台名次保留前 100 | 旧榜独立标作官方参考。新榜按单地址资产、外部流量、成本与收入计算 |
| 收益率、趋势 | `leaderboard/period.ts projection, periodStats` 取两端 realized_pnl 与 unrealized_pnl 的和之差，除以 `purchases` 双向读取的公开买入额。趋势是降采样后的相对首点变化 | 算术由本项目完成，数据仍依赖官方。新榜分子为同窗账户经济净收益，独立校验分母。新榜不拼接旧曲线 |
| 盈利占比、已结束头寸 | `period.ts resultsPage, results` 合并已平仓和已解决但未退出的记录，计算盈利头寸数与结束数之比 | 保留旧统计供参考。新榜列成交数和纯交易收益，避免把头寸占比当胜单率 |
| 当前持仓、未结算 | `sources.ts positions, marks, quotes`，`leaderboard/snapshots.ts positionSnapshot, pendingSnapshot`，`trading/detail.tsx Current` | 仍为现时查询。账本历史时点只能用当时的链状态和证据定价 |
| 历史、逐笔、成本 | `walletPage → useHistory / scanPeriod → tradeResults, tradeLines → Ledger, Timeline`。公开记录的 FIFO 分摊及现时估价属于估算 | 保留原观察。新增带订单日志的独立卖出索引，展示卖出毛额、成本、费用及净额。原估算不写入账本 |
| 模拟账户 | `copy-trading/engine.ts applyScan, assertLedger` 与 `simulation.ts simulate` 使用虚拟资金与自身持仓。托管使用市场深度，本机旧策略按公开价格 | 既有计划按版本兼容。新增钱包计划只接收独立订单，信号缺失不补造。Agent 继续使用 Olas |
| 采集与更新 | `src/services/polymarket/source.ts PublicReads`、`src/services/cache/store.ts cached`、`snapshots.ts calculate`、`portfolio/account-api.ts tick` 及 Worker/VPS 唤醒 | 新账本使用独立本地任务与证据库。用户请求只读有期限的公开投影。正式调度未接入 |

## 缺陷与风险登记

P0 会直接阻断安全使用、核心正确性或必要证据。P1 可明显改变排名、核算或账户行为。P2 影响可解释性、时效或覆盖。P3 影响复测与维护。每行先给触发条件、原因及影响，再给复现、处理和回归结果。测试文件均在 [tests](../../tests/) 下，命令和版本见[测试记录](testing.md)。

### P0

| 编号及文件、函数 | 触发、原因、影响 | 复现 | 修复及回归 | 本次结果 |
| --- | --- | --- | --- | --- |
| P0-01 · `trading/period-activity.ts scanPeriod.walk`，`sources.ts walletPage` | 同交易同值拆单，展示键碰撞即跳过后行，损失数量和成本并污染整个代币 | 两笔完全相同买入加一笔不同买入。旧版 3 变 2，两行全被标疑 | 保留多重集合，分开观察与链上身份。`protectAllocation` 隔离无法配对的批次。测 G、跨页与大样本 | 程序修复通过。真实 89,636 条回归阻断，见[根因](incident.md) |
| P0-02 · `sources.ts wallets`，`leaderboard/board.tsx Ranking`，`trading/detail.tsx Detail` | 平台排名与单钱包曲线或现金流相反。旧榜无资产层交叉核验，可能将未核实收益当作已验证结果 | 令同口径官方为正 400 万，独立为负 10 万，再改变窗口或主体 | 独立来源分榜，`verify.differenceReason` 核对主体、区块、收入和费用。同口径冲突暂停，异窗不互证。测 I、浏览器来源切换 | 本地通过。真实月榜差异未定因 |
| P0-03 · `leaderboard/period.ts projection`，`trading/trade-results.ts tradeResults` | 无完整期初仓位、费用和外部流量时，卖出获赠仓位或结算后再赎回会被误读为新增利润 | 用零价转入后卖出、持有已结算未赎回头寸、期内只转账三组回放 | `reconciliation/ledger.ts replay` 分开外部价值、成本及现金。按结算权重置剩余成本，逐资产校验。测 A、C、D、F 和结算 | 隔离样本通过。真实来源成本与所有权未证实 |
| P0-04 · `scripts/reconciliation/xtx.ts incidentGate`，`review.ts verifyArchive` | 缺旧分支、原始页、同期历史状态与独立索引时，复述附件数值会造成假通过 | 在当前材料上执行 `npm run --silent audit:xtx` | 对原始摘要、双向记录、订单、账本及区块逐层核验。缺件非零退出。伪造证明和缺页负例回归 | 正确拒绝，退出 2。补件前阻断 |
| P0-05 · `scripts/check-wallet-release.mjs`、`dashboard/app.tsx Discover`、`worker/` 入口 | AUTH-01/02 未解除。误把只读或邮箱测试当作真实钱包签核会暴露用户 | 执行钱包门禁，检查匿名首访及旧入口。真实环境不触发连接 | 保留禁用。测默认拒绝、无钱包浏览和伪造来源。仅在独立复核及用户限定授权后才可重议人工验收 | 钱包验收阻断，见[逐项记录](acceptance.md) |
| P0-06 · `portfolio/account-api.ts store`、`copy-trading/execution.ts scan` | 候选实现初版在报价时读取核实信号，落盘前撤销、换代或过期仍可能扣模拟资金并跳过同步位置 | 读取后、条件写之前分别改这三项。20 个目标中只撤销一个 | 每个实际消费的信号都绑定来源、代次、截止、到期时间和摘要。条件写内再核对全部最新有效行及数据库时间。测 A18 和本地 D1 多目标整批重试 | 已复现实例修复。三种状态都没有改变账户，重试无重复。目标库尚未收到上游撤销的风险仍在 |

### P1

| 编号及文件、函数 | 触发、原因、影响 | 复现 | 修复及回归 | 本次结果 |
| --- | --- | --- | --- | --- |
| P1-01 · `leaderboard/purchases.ts purchases`、`period.ts periodStats` | 双向共用同一索引。漏掉同一页仍可一致，500 × 10 上限也无法覆盖超高频 | 返回共同截断、重复游标、同值拆单、金额缺失和第 11 页 | 保留旧拒绝规则。新 `pages.ts comparePages` 校验原文多重集合，`transactions.ts reconcileTransactions` 另对链上数量及金额 | 注入异常均未放行不可信分母。真实游标深度待测 |
| P1-02 · `leaderboard/snapshots.ts calculate, resume`，`integrity.ts ranked` | 旧榜从候选集先核足 100 个即停，后续可能有更高收益率。重试耗尽还可能以部分新结果替代旧代 | 在靠后位置放最佳比率，或让第二轮更新反复失败 | `staging.ts frozenRoster, stageBoard` 固定有序来源，所有候选都有结果才生成。旧参考限制部分覆盖。测 1,000 户、缺一户、并列及缓存失败 | 独立榜通过。旧参考仍是已读样本排名，真实覆盖未证实 |
| P1-03 · `leaderboard/period.ts projection`，`scripts/reconciliation/references.ts pnlEndpoints` | 全期 realized-only、含浮盈有限窗、多人钱包、小时或天边界混用，可能得出错方向或重复计入浮盈 | 同一组合改字段、地址、区块或前移一小时 | 每行记录起止、主体、字段与收入口径，比较前校验分解关系和范围证明。测 references 与 I | 本地通过。缺原始月榜精确截止时不对同窗作断言 |
| P1-04 · `sources.ts marks, quotes`、`trading/detail.tsx Current`、`snapshots.ts pendingSnapshot` | 当前报价、过时报价或后来结算覆盖旧区块，导致已关闭市场、历史未赎回权利或低流动性资产错估 | 将最新价格移至截止后，缩小深度，令结算同秒晚一块 | `valuation.ts valueSnapshot` 严格按时间和块，复核历史深度与兑付规则。测 H、J、历史盘口、过期和保留结果 | 本地通过。目标月历史价格金额覆盖未知 |
| P1-05 · `trading/trade-results.ts tradeResults`，`period-activity.ts scanPeriod` | 期初有仓位或本期只卖出，按当前页起算的 FIFO 会漏掉前史和期初浮盈 | 单份成本 200，期初 800，期末 900，另加跨窗部分卖出 | 期前全量资产发现或可信断点，保存成本批及移动均价，扣回开窗浮盈。测 F、休眠资产和 7 次续算 | 隔离结果为 100，缺期初拒绝 |
| P1-06 · `trading/detail.tsx Ledger`、`reconciliation/ledger.ts replay` | 同一交易含订单、ERC-20/1155 日志、拆并和费用，直接求和会双记。等额收付还能掩盖伪造的抵销分录 | 用净额为零的虚增奖励、负风险转换、批内转移和重复赎回重放 | 分开事实和经济分录，核对每资产净额及收付方向，限制手续费抵扣。测 E、Polygon ABI、合约转换及总额不符 | 本地通过。未支持合约及混合变换逐案复核 |
| P1-07 · `reconciliation/relationships.ts consolidate, transferScenarios`、`ledger.ts replay` | 集中转入、对向打款、循环或转出亏损仓。将平台成本、原持有人成本或最近支付直接当公允价值，会夸大回报 | 同一方向转入但分别给出赠与、对价、同权及未知四种证明 | 分列成本依据。镜像、同权及估值缺一则不出实际合并收益。测试 C/D、往返与循环图 | 合成通过。19 个地址及任何共同控制关系均未确认 |
| P1-08 · `copy-trading/execution.ts scan`、`engine.ts applyScan`、`simulation.ts absorb, simulate` | 公共记录重复、旧成交回补、普通转入或跟随者没有目标仓位。照抄目标盈亏会凭空增值 | 重发同一订单，加入充值、归集、奖励、转仓及未持有资产的卖出，再中断重放 | `signals.ts buildTape, tapeAfter` 仅发有确证订单，消费端使用自己的资金、可用档位、仓位、风险参数及结算。测 signals、四处中断、重复扫描 | 隔离通过。原策略保留，新增计划无核验流时不交易。无正式信号流 |
| P1-09 · `src/services/cache/store.ts cached`、`reconciliation/publications.ts load, publish, revoke` | 并发旧写、损坏摘要、过期或重组后回落上代，会给已失效结果重新授信 | 乱序发布、篡改正文、保留可用旧代后撤销最新代、替换父块 | 条件写入，绑定摘要、流、版本与截止，保留撤销行，重组使下游暂存失效。测 publication、archive、D1 及备份恢复 | 本地通过。跨库撤销传播尚未接正式链路 |
| P1-10 · `sources.ts walletPage`、`src/lib/accounting.ts`、`reconciliation/amount.ts decimal, atoms` | 大额、超 6 位小数、JSON 数值与原始整数发生精度丢失，排名或估值相差一个最小单位 | 大于 2⁵³、uint256 边界、极小价格、循环小数拆分和并列比率 | 新链路解析数值原文、BigInt、末批吃余数、比率交叉相乘。旧界面仅作参考，模拟账户保持安全整数上限 | 精度与属性测试通过。超精度或不安全数拒绝 |
| P1-11 · `portfolio/account-api.ts accountApi, tick`、`scripts/vps.mjs openStore` | 客户端直写、迁移混用、账户租约重入会改变余额或收藏 | 两用户交错及旧会话请求，旧库带账户逐行升级，写入各阶段中断 | 只允许服务端命令、版本及租约检查，投影表独立追加，证据库应用标识隔离。回归 D1、upgrade、cutpoints、backup | 隔离通过。生产账户未接触，不能推断生产状态 |
| P1-12 · `reconciliation/transactions.ts reconcileTransactions`、`scripts/reconciliation/pages.ts decodeJson` | 候选实现中省略可选的订单报价时，交易总数和总额相同可能掩盖逐笔数量、付款变动。重复 JSON 字段也可能覆盖金额 | 同交易内对调两单的量或付款，倒置日志顺序。使用转义等价的重复字段 | 各订单独立对账并校验日志顺序。解析原文拒绝重名键。测 incident、ingestion | 正例保留双笔，三类篡改均拒绝。未知分摊不可生成逐笔利润 |
| P1-13 · `scripts/reconciliation/chain.ts PolygonReader`、`jobs.ts schedule` | 高持仓量、长扫描下单次预算不足，重启从头扫描会令后半段永远缺失。重组后还可能复用旧任务 | 两个发行合约下查询 295 个资产，限 500 次。中断后继续并替换分叉 | 分段固化状态和日志请求，绑定分叉版本，恢复时重验归档和边界，失效代不得直接重放。测 polygon、ingestion | 593 条余额请求无重复丢失，旧分叉不再使用。真实节点的归档深度和额度未知 |

### P2

| 编号及文件、函数 | 触发、原因、影响 | 复现 | 处置及回归 | 本次结果 |
| --- | --- | --- | --- | --- |
| P2-01 · `trading/detail.tsx Timeline, Ledger`、`dashboard/data.ts useHistory` | 跨页相同特征复用行键，或同游标循环。最新一笔就可能被隐掉 | 两页含相同成交，第二页又返回前一游标 | `observations.ts` 重编列表键，检测游标环。测重复键、时间排序及历史按钮 | 本地通过。保留观察不等于全部确认为成交 |
| P2-02 · `src/services/markets/sources.ts walletPage`、`leaderboard/period.ts results` | 全历史参数未明确支持，默认时间截断或 CLOSED/OPEN 缺页会失真 | 只返回近期或截断结算页，注入窗口外记录 | 显式起始秒、错误窗口拒绝，分页不完整显示缺口。回归 history、windows、S8b | 隔离通过。历史深度仍需上游实测 |
| P2-03 · `src/services/polymarket/source.ts PublicReads`、`scripts/reconciliation/jobs.ts workOnce` | 超限、超时、截断或重试期间混入新游标，造成长尾与半成品 | 注入 429、5xx、游标错位和工作进程退出 | 原文、页收据、租约、重试预算、按地址串行，重试保留前页。测 ingestion 与故障恢复 | 本地通过。RPC 实际历史高度、延迟、额度未知 |
| P2-04 · `portfolio/account-api.ts tick`、`copy-trading/execution.ts scan` | 每次唤醒的处理量有限。计划堆积可能越过信号保留期或恰逢上游失败 | 100 计划虚拟推进 72 小时，对比每分钟与每小时唤醒 | 旧进度不跳页，新流过期停止推进。测 backlog、scan-cadence。上线前按可用配额扩增工作量并建补档 | 仍有容量风险。每分钟唤醒最慢滞后 540 秒，不能承诺实时执行 |
| P2-05 · `leaderboard/board.tsx Ranking`、`dashboard/verification.ts useVerification`、`scripts/vps.mjs createApp` | 每次切换重取四期或首屏等完整历史会阻塞。数百 KB 投影在弱网放大等待 | 四期、每期 200 个不同入榜摘要，开启限速，切换后进入索引 | 后台生成两榜，匿名预取，校验后复用。VPS 压缩静态及指定公开投影。测 verification-performance | 已测离线服务，长尾波动和公网时延仍待实测 |
| P2-06 · `trading/detail.tsx Detail`、`reconciliation/verify.ts verify` | 奖励主导、异常小分母、大额仓位转入、单一事件或价格失效，被解释为可复制的交易能力 | 改变收入结构、分母、深度或转入对手数 | 分列交易、非交易与外部流量。小分母极端比率排除，异常入复核。测 reporting、properties | 已分列，所有自动推荐为关。无完整事件映射时不计算事件集中度 |
| P2-07 · `reconciliation/publications.ts load, publish`、`drizzle/0006_reconciliation.sql` | 候选初版对存档按流聚合取最大版本，写入检查同时比较代次和截止。随历史增长，首屏和更新不断多读旧行 | 本地 D1 写入四期共 10,000 行存档及有效、撤销、过期、损坏四种最新版本。读取并尝试以旧截止替换 | 通过主键倒序逐流限一行，在同一条 SQL 返回，随后核验状态。代次与截止分开走索引。D4 比较 rows_read 并断言四种状态和拒绝回退 | 查询从 10,016 行降至 4 行，单次新版本条件写最多从 2,502 行降至 3 行。未测正式 D1 延迟及账单 |

### P3

| 编号及文件、函数 | 触发、原因、影响 | 复现 | 处置及回归 | 本次结果 |
| --- | --- | --- | --- | --- |
| P3-01 · `tests/audit/backlog.audit.mjs`、`cutpoints.mjs`、`vps-soak.mjs` 的上游桩 | 模拟响应无视请求起始时间，掩盖对越窗数据的依赖，令恢复测试误走拒绝分支 | 同一账户推进游标后再次注入旧成交 | 按请求提供时间窗，另用 S8b 注入越窗。保留未重复买入、流水、收藏与余额断言 | 正反向均已实测 |
| P3-02 · `tests/browser-launch.mjs browserLaunch`、`tests/audit/browser.audit.mjs` | 标准浏览器下载或启动失败，可能遗留服务，影响后续复测 | 在受限镜像运行标准 QA 与隔离替代套件 | 默认仍使用项目版本，显式配置才使用系统二进制，失败清理。另测 WebKitGTK | 替代路径有结果。原版三引擎全套仍阻断 |

## 已修复与未解决清单

**已修复或在候选链路隔离**　P0-01 的程序错误，P0-02、P0-03 的口径误用路径，P0-06 的事务时序问题，P1-01 至 P1-13 的本地复现实例，P2-01 至 P2-03 的分页与恢复，P2-05 的请求阻塞，P2-06 的指标混淆，P2-07 的历史索引扫描，P3-01 的模拟缺陷。部分旧逻辑出于历史与策略兼容仍存在，只能作参考。没有回填过往结果，不能把这些修复外推到既有用户的历史盈亏。

**仍阻断**　P0-01 的真实规模与成本、P0-02/03 的实际净值和收益冲突、P0-04 的证据链、P0-05 的安全签核。P1-02、P1-04、P1-06 至 P1-09、P1-11 仍需真实分页、深度、合约、来源、信号、跨库撤销和发布演练。P2-04 的容量、P2-05 的公网性能、P3-02 的原版完整 QA 暂无通过结论。详见[验收与回滚](acceptance.md)和[后台方案](operations.md)。
