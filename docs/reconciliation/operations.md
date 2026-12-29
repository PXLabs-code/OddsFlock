# 后台采集、核算、备份与恢复

2026-12-29 补充流程涵盖[公开参考榜预热与限流](warmup.md)、[正式来源只读检查](public-acceptance.md)、[事故钱包的公开买入补采](capture.md)与[双节点现金对照](incident-cash.md)。库间操作增加[优先处理撤销的有限批次](dispatch.md)和[D1 离线副本逐表比对](restore.md)，均未接入正式库。初版操作记录如下。

**当前状态**　仅在隔离环境验收。没有配正式数据库或发布队列，没有启动常驻采集、扩大钱包名单、增加付费资源或改变线上任务。以下命令以仓库根目录、Node 24 及锁定依赖为前提。不要在有用户凭据的环境运行来源测试。不要把真实账本、身份材料、浏览器会话或认证信息放入项目或上传到聊天。

## 一 可直接复现的离线流程

```sh
npm run --silent reconcile -- help
npm run --silent reconcile -- explorer
npm run test:reconciliation
node --import tsx tests/audit/reconciliation-cli.mjs --isolated
node --import tsx tests/audit/reconciliation-cohort.mjs --isolated
npm run test:reconciliation-scale
npm run --silent audit:xtx
```

最后一条在现有材料下应退出 2。`explorer` 只读三笔[窗口外交易](samples.md)的公开数字摘录。CLI 演练临时生成手工可检查的[完整合成输入](../../tests/unit/reconciliation-bundle.ts)，运行实际命令，逐次重启，验证导入回滚、错误复核、断点、订单和报告。千户演练创建两个临时 SQLite 库，从 A/B/C/D 合成响应核对到公开接口和前端排序，再注入重组。压力样本只验证程序和容量。这些演练都不在正式环境创建记录。

[命令入口](../../scripts/reconciliation/cli.ts)使用固定 `.px-lab/reconciliation/public.sqlite` 及其同级 `inbox/`。`summary` 会初始化空的本地证据库，`help`、`explorer` 和无评估编号的 `xtx` 不打开该库。输出为 JSON，最小单位整数为字符串。退出 1 表示输入、格式或核验错误，2 表示相应门禁未满足或观察不完整。0 表示该命令正常结束，仅 `assess/restore` 的 0 代表对应历史评估为 VERIFIED，仍需检查资格、时效及发布门禁。

## 二 既往事故材料

原目录 `.px-lab/xtx41/` 只读。根目录的 report.md、followup.md、phase3/report.md 以及 11 份 CSV 缺件见[清单](evidence/xtx-gate.json)。逐一对副本和独立保存的摘要核验。脚本记录文件存在性、长度与摘要，不擅自解释未知 CSV 列，不会将这些汇总表当原始页。原文件已经存在时不改名、不覆盖、不补写。若需组织文件，用隔离副本保持原始字节。

同目录在**隔离副本**提供 `pages-v1.json`，字段为 `wallet`、`start=1795867724`、`end=1798459724`、`DESC`、`ASC`。两数组均按取得顺序保存 `{path, cursor, sha256}`，path 为相对路径，cursor 为发请求时的游标，第一页是 null。使用原始 BUY 分页响应，含 data、pagination、has_more 与 next_cursor，每页至多 500 行。不以事后按另一时点重查的页面替代原件。两个方向比重数，无需同一秒内排序相同。

`npm run --silent reconcile -- xtx "$ASSESSMENT"` 会同时重放账本并核对完整买卖记录中 BUY 的多重集合。检查旧规则假设、漏计额、逐单数量、实际现金、币数、费用、证据完整度和不相关行标疑。程序假设不符时给出差异项，不能调整输入迎合原数字。两端高度与附件建议值的差异单列，是否正确以夹定时间的块头为准。买入回归、账户收益、可信榜资格及发布许可是四个不同判断。即使所有买入都已逐笔对上，也不会代为签核。

## 三 归档、复核与重放

1. 在仅操作者可读的目录准备原始字节与清单，先以外部保存的来源记录校验。清单为数组，每项含 `path, sha256, source, upstream, request, captured, status`，可附预期 `id`。source 限 A/B/C/D，upstream 只填白名单主机，request 为请求路径与精确查询串或规范 RPC JSON，captured 为实际取得 UTC 秒。每批至多 10,000 项，每件最多 16 MiB，建议按更小批次。拒绝未来采集时间、哈希不符、错误来源和手工导入审批记录。原件批量写入同一事务，块头的规范链登记在其后单独进行。遇到冲突保留痕迹并停止。
2. 检查导入的编号。组装 [Bundle](../../scripts/reconciliation/review.ts) 与 [Audit](../../src/features/reconciliation/model.ts)，包含经济分录、合约有效区间、各提供方链号、面额、块头、下一块、最终性、历史状态、双向原页、日志覆盖、每笔独立索引、赔付及可选深度。展示钱包名、官方收益和缺页数量都不能替代证明。
3. 独立逐项核对业务解释、归属、合约历史及分页完整度。将 `digest` 的 inputDigest 与审批文件匹配，审批文件含 `inputDigest, rationale, findings`。每项 findings 为 `{purpose, proof}`。purpose 须为代码 policies 允许的目的，proof 指向已归档原文。理由 20 至 4,096 字符，必须给出可核查依据。修改输入后旧审批失效。源码证明、实际部署字节、资产解释、官方主体范围与交易对价各自核实。禁止批量自动同意。本地审批是操作者信任边界，未实现组织级双人签章。
4. `assess` 保存输入、结果、成本、证据引用和异常。`restore` 按原始版本与原核验时间从材料重算，对比完整内容及编号。`replay` 是无信任回调的裸输入调试，永远不能放行。`journal` 的 offset 按交易计，默认每页 100 笔。`trace` 的输入为 `{ids, control?}`，只有对应每户均证明控制权才要求合并。
5. `checkpoint` 取该地址、该高度以内最近的有效续算点，仍需匹配请求时间与规范块。`prehistory` 使用 `{checkpoint}` 或 `{logPages}`。后者从 0 到期初块逐过滤器无缝覆盖，期内另用 logPages 覆盖期初后一块至期末块。双发行方时历史余额映射键为合约地址加斜线和 token。CTF 赔付证明按 `原件编号/token` 存合约、结果、条件、分母和映射。模块结果核对结构条件与结果索引。

以下仅列有真实脱敏原件后可用的命令。变量对应上一步经核验的输出编号。逐项读完结果后继续，不能把失败视为无交易。

```sh
npm run --silent reconcile -- summary
npm run --silent reconcile -- import manifest.json
npm run --silent reconcile -- book-quote "$PROOF" "$TOKEN" mid
npm run --silent reconcile -- digest bundle.json
npm run --silent reconcile -- review bundle.json review.json
npm run --silent reconcile -- assess bundle.json
npm run --silent reconcile -- restore "$ASSESSMENT"
npm run --silent reconcile -- journal "$ASSESSMENT" 0
npm run --silent reconcile -- checkpoint "$WALLET" "$HEIGHT"
npm run --silent reconcile -- trace group.json
```

## 四 只读采集与增量调度

[任务计划](../../scripts/reconciliation/jobs.ts)为一个范围和一种工作。公共字段有 run、task、wallet、period、start、end、budget、可选 rpc。run 只用 1 至 64 位小写字母、数字和连字符。start、end 是 UTC 秒。只允许预设的公开 Polygon 节点，其他主机在[读取器](../../scripts/reconciliation/public-read.ts)写死。不能放认证材料或任意 URL。以下为**计划格式**，未安排线上运行。

```json
{
  "run": "xtx41-boundary-check",
  "task": "anchors",
  "wallet": "0xad5353afe30c2da57709e2704ef3ccdcf67eef24",
  "period": "month",
  "start": 1795867724,
  "end": 1798459724,
  "opening": 98108164,
  "closing": 99836127,
  "budget": 12
}
```

`enqueue plan.json` 只写本地队列，返回任务编号。`job "$JOB"` 查看状态。只有 `work-once` 会领一个就绪任务并可能对外只读请求。队列可能有其他待办，执行前先看 summary 和对应 job。没有授权、预算、端点权限或重复采集必要性时不运行。没有内置常驻轮询，未来后台可由独立低权限服务按配额逐项调用，并在 review、预算耗尽或熔断时停查。没有从用户访问或邮箱账户时钟触发链上历史重算。

| 任务 | 额外输入与产出 |
| --- | --- |
| probe / references | 小样本验证时间、方向、游标、偏移与重复读，对照状态水位、榜单、曲线等。缺证时返回 INCONCLUSIVE。空页或响应相同不能证明没有交易 |
| daily | date、maxPages。只读 UTC 日切对照，记录覆盖限制，按接口要求间隔与分页。不得将闭日抽样直接替代期初 |
| activity | maxPages、limit。全交易双向走完游标，按 run、地址、方向、限额和窗口复用页收据。单向不超过 10,000 页，单页至多 1,000 条也受上游约束 |
| anchors / code | 起止高度可选，无高度时二分夹定。code 按 kind、height 保存代码、面额与摘要。两侧检查同一块哈希 |
| discover | first、last、span、cap。每任务至多 100 万块，初始 span 不超过 50,000，cap 不超过 10,000。每次预算至少 2 次。按地址、方向、单项或批量分流。满页或范围错误二分，保存要求拆分的原始响应，单块仍触顶不放行 |
| receipt | tx、registry。读取回执与独立索引，解码并生成候选分录，不自动接受推断 |
| state | anchor、registry、tokens。每次预算至少 3 次。按指定块逐币、逐发行方查余额。未完成时保留每个已解析状态调用的原文，运行前后都重新查块头 |
| market / book | token，market 另需 condition。区分官方 as_of、映射、结算线索、费率和原始盘口。当前盘口不能回填过去 |
| payout / module-result | anchor 配 ctf、condition、outcome 或 module、token。历史节点不支持就保留缺口 |

每任务每次尝试最多 500 次外部请求，重试也消耗预算。单读取器默认至少间隔 500 毫秒，单次超时 12 秒，响应最多 16 MiB。对传输失败、408、429、500、502、503、504 最多尝试 3 次，1、2 秒指数等待并尊重更长的 Retry-After。超过 15 秒的等待交还任务队列。400、结构改变、未知链、错误块和单块仍超限不盲重试。任务按相同规范计划幂等，不同钱包可并行，同地址一次一份租约。单次 work-once 租约 3 小时，过期后旧令牌不能提交。任务级退避取 Retry-After 与指数等待的较大值，指数项封顶 3,600 秒，连续 8 次失败转复核。耗尽预算只自动重试可续读的 activity、discover、daily、state。连续重试达到上限后保留原件，调整分片或预算并生成新计划。

状态调用按 run、节点、钱包、块高、块哈希、影响该高度的重组记录、合约和完整调用数据复用。每次复用重验来源、请求全文、状态、内容摘要、RPC 协议和返回整数。日志页和区间二分也绑定对应的重组记录。发生重组时重新计算链上任务编号，旧轮次不得作为新一轮的完成证据，旧原件保持可查。看到相同的块哈希再次出现仍按新轮次处理。若疑似节点滞后或不诚实，换独立来源并使用新 run。

调度以已确认块和最新有效续算点为起点，按钱包分片，复用同一 run 的不可变页面与历史凭证。先处理小型权限内任务，再逐段处理高频地址，避免整榜等待一个远程调用。分段结果不得提前入榜。多个进程共享上游额度时还需在服务层限制总吞吐，读取器的进程内间隔无法保证全局配额。超过时限保留上一完整版本，过期后明确提示。

## 五 数据库映射、暂存和投影

[离线库](../../scripts/reconciliation/archive.sql)使用 SQLite WAL、FULL 同步、外键和 5 秒 busy_timeout，独立 application_id 为 1347308593。拒绝把既有应用库当作证据库打开。以原始证据、规范输入、版本化评估为核心，不为每个只读派生字段复制一张易漂移的表。

| 逻辑对象 | 实际位置与索引 |
| --- | --- |
| 钱包、钱包关系 | assessments 的 wallet、period、cutoff 索引。关系由转移分录、镜像与来源重算，没有未经核验的持久身份合并表 |
| 原始链和 API | artifacts 保存未修改响应及来源、请求、时间和校验，按来源请求查历史，禁止普通更新删除。blocks、reorgs、raw_chain_events 保存规范块、分叉和已验证日志索引 |
| 规范交易、成交、转移、费用 | inputs、assessments.input 保留完整回执与解释，ledger_entries 按评估、交易、序号唯一，按高度和代币检索。未知或未核实记录仍有原文 |
| 持仓批次、余额、历史价格、结算与转移归因 | inputs.bundle 和 assessments.result 保留前后余额、成本、估值证据及结果。checkpoints 按钱包、高度、块哈希、版本和评估索引 |
| 收益快照、验证、证明及异常 | assessments、approvals、reviews。ID 绑定规范输入、规范结果、版本和材料摘要。撤销保留行，复核时拒绝过时或被篡改的审批 |
| 后台任务和断点 | jobs、work_items、page_receipts。租约、重试、失败码、下一游标、计划与结果分别存储 |
| 榜单快照与依赖 | staged、constituents、roster_sources。应用库只增加 [pnl_publications](../../drizzle/0006_reconciliation.sql)，行键为 stream 和 generation，另索引 stream 与 cutoff 以及 expires。逐流按代次倒序限一行，核验撤销及过期前不排除任何最新行 |

`stage-board roster.json` 的输入有 period、start、cutoff、roster、ids、sources。最后三项分别为按来源页顺序的完整候选地址、每户评估编号、官方排序页原件编号。先核对不少于 1,000 个不同候选与连续游标前缀，再逐户重放，有资格的候选须保留原榜对照。金额、比率各算自己的前 100 和并列名次，放在同一代的独立索引中。不能靠不报异常户或改变顺序得到更好的榜单。

`stage-operations "$ASSESSMENT"` 生成 6 种最多 100 笔的时间、卖出盈亏和比率索引。`stage-tape "$ASSESSMENT"` 只收已核验订单，并核对供本机使用的盘口及结算。`staged "$STREAM"` 读取最近一代。三种流名依次为 `board/day` 等、`operations/评估编号`、`orders/小写地址`。禁止把旧代或用户上传的 JSON 提交到应用库。每个投影序列化后最多 1,000,000 字节，超限保留上一完整版本。

[跨库传递](../../scripts/reconciliation/relay.ts)仅有离线程序调用接口，需要显式传入证据库和限定数据库对象。没有把写入口放入 Worker、前端或任务 CLI。先向目标表同步仍在有效期内的撤销行，按原随附名单、审批和原始证据重建完全相同的一代，再用条件 INSERT 阻止旧截止、同代异文或迟到任务覆盖。重读两端，提交期间来源撤销或回读不一致则撤销写入。再次调用幂等。证据库和读库跨进程不具备分布式原子性，进程恰在提交后退出、权限错误或链路中断时仍需监督器优先重试撤销和停用受影响的流。未正式接通此监督器，不能承诺即时撤销。

同高度替换会从分叉点开始使区块退役，连同依赖下一块的 H−1 评估与后代一并撤销。无法确定共同父块时保守撤销所有可能依赖。触发器级联失效暂存投影。保留旧分叉、重组记录和待复核任务。先从独立来源核定共同祖先，复核新头与所有锚点，再从可信断点增量重放。修复必须新编号、新代次。不得删除撤销行来恢复旧榜。

同源公开调用用 `X-OddsFlock: discover` 和 GET `/api/v4/discover/`。action 分别为 verification、operations 搭配 audit、signals 搭配 address。前端只在内存短暂复用，禁用本地持久信任。默认 60 秒复查榜单或在到期时提前复查。旧 discovery_cache 独立保留对照，同窗同地址按标识比较，不能跨代拼接。浏览器不参与证据采集和重算。

**模拟计划兼容。** 新钱包计划使用 orders-v1，缺连续订单、报价或可用分母时保留进度。只有实际买卖产生信号。拆分、合并、迁移、归集和转换不复制，模拟账户没有另行发起这些操作的策略。赎回只处理自身实际持仓。托管模拟使用自己读取的可用深度、同期规则、止盈止损和可用余额。写账户的同一 SQL 逐项复核已消费信号的流、最新代、摘要、截止、撤销和有效时间。即使没有新增订单，只要推进游标也须检查。任一项换版、撤销或到期会取消整个旧批次。保留上次账户和历史，按失败退避重新计算。本机新计划按核验流附带的盘口与数量上限执行，旧计划保留兼容执行。延续模拟不另加费用的原业务假设，不能据此声明实际净回报。调整原计划不会隐式迁移。未来若要切换版本，先由用户选择，冻结旧计划最后已对账位置及库存、保留历史，核实新起点无重叠和缺口后另启版本。未提供自动转换或自动清仓。

## 六 迁移、备份与恢复

基线六份 SQL 原字节不变。候选仅在 [journal](../../drizzle/meta/_journal.json) 末尾追加 0006。D1 和 VPS 都按清单顺序执行。D1 只做本地 workerd 演练，VPS 只用隔离 SQLite。当前没有导出或迁移任何生产数据。结合 [VPS 迁移](../vps.md)使用。

1. 正式实施前必须先满足[发布门槛](acceptance.md)。单独核对来源、构建摘要、六份历史迁移、加密备份空间、可回退构建、已批准停写时间和所需维护权限。暂停调度、账户写入及迁移，待在途事务结束。逐库备份，记录可信时间、代次、独立保存的摘要与行数。不同库的快照无法用两次独立命令保证同一瞬间。
2. 本地 Linux 与 Node 24 可用 [备份工具](../../scripts/reconciliation/backup.mjs)。必须在受控文件系统，根目录归当前服务用户且仅本人可访问。账户与证据用不同加密存储位置和不同访问组。工具只读源库，拒绝错库、符号链接、硬链接与不安全输出目录，在新随机目录中制作一致 SQLite 备份并复核摘要、完整性及外键。不要只复制运行中的主文件。不要把含会话的完整快照放在 web 根目录、源码仓库或聊天中。
3. 下列为授权维护环境的调用形式，路径须由本机操作者提供。保存返回的相对目录及 SHA-256，独立留存并保护摘要。恢复时先在空目录复制到新文件，确认没有旁路 WAL，校验副本。校验前禁止覆盖运行文件。损坏或任何失败的输出应隔离，不得投用。

```sh
umask 077
node scripts/reconciliation/backup.mjs save evidence "$EVIDENCE_DB" "$EVIDENCE_BACKUPS"
node scripts/reconciliation/backup.mjs save accounts "$ACCOUNTS_DB" "$ACCOUNTS_BACKUPS"
node scripts/reconciliation/backup.mjs verify evidence "$RESTORED_EVIDENCE" "$EXPECTED_EVIDENCE_SHA"
node scripts/reconciliation/backup.mjs verify accounts "$RESTORED_ACCOUNTS" "$EXPECTED_ACCOUNTS_SHA"
node scripts/reconcile-paper.mjs --read-only "$RESTORED_ACCOUNTS"
```

4. 用隔离副本测试应用启动和完整重放。逐用户比对账户版本、可用资金、每批持仓成本、流水、收藏与计划进度。核验会话处理符合恢复时点，跨域迁移或疑似回滚泄露须撤销旧凭据，禁止复活已登出会话。查规范头、证据摘要和队列租约。平台 D1 需用该环境批准的一致导出或时间点恢复，导入隔离目标并执行同样核对。没有实际生产 D1 恢复证据。
5. 先发布兼容 0006 的只读回退构建，再按策略启用数据投影。紧急回退先关新数据入口和新信号，撤销相关代次，保留历史。VPS 的 `openStore` 拒绝包含未知较新迁移的库，不能用只识别 0005 的旧程序直接打开 0006。首选保留 0006 的兼容修复。若必须恢复较老副本，先对比并安全补齐恢复点后的用户变动，禁止丢失新写入或用回放制造重复下单。不得回退安全拦截、删表、改写迁移哈希或恢复被撤销的投影。

`tests/audit/reconciliation-backup.mjs --isolated` 已用新建的带 WAL 数据库验证备份、恢复、升级、重启和撤销。没有生产 RTO/RPO 测量。建议在部署环境分别测完整恢复时长和可接受数据损失，未签核前不得假设数值。

## 七 资源和费用

开发前场景和假设见[架构评估](architecture.md)。本次实测合成的单日 1,000 户各一笔、两套端点和 21,012 项归档材料，本地证据库约 76 MB，三种公开投影所在库约 148 KiB。多项证明可跨户复用，真实回执、成交密度、索引、归因复杂度和窗口重叠会大幅改变这个比例。单户 89,636 笔压力测试峰值约 1 GiB，暂不适于在用户请求或受限 Worker 内执行。实测方法与完整数字见[性能报告](testing.md)。

- 若四期全量每小时各保留约 120 KiB 榜单一代，每天约 11.25 MiB，30 日约 337.5 MiB，仅为榜单投影，不含操作索引和信号流。转冷时保留原件、输入版本、撤销记录及重算能力。上线前必须定保留期、备份份数和容量阈值。当前没有自动清理真实历史的脚本。
- 冷启动时按事故候选区块跨度，1,727,963 块按 2,000 块约 864 段，六个过滤器即约 5,184 次查询，另加历史前段、单交易回执、第三方对照及余额。若发现 U 个代币和两个有效发行方，仅两端持仓读取的上界约 4U 次，另计现金、分子分母和版本。历史节点费率、服务条款和单位额度未获证实。禁止为补数据自动购买套餐。
- 月成本按主机和存储固定费，加各服务量超额度部分乘对应单价，再加请求出口和异地备份。未获合同时不填虚构币值。5.72 GiB/月是架构中较低活动假设的原文增量，不能拿它推算完整库零成本运行。未新建计费资源。
- 监测各环节最近成功截止、滞后时间、每钱包积压、空页与重复游标、失效合约、不可估值敞口、余额差、可比差额、审核队列、节点失败率、撤销传播及剩余空间。出现错误准入或账本差额立即停止受影响投影。必要时按钱包哈希分片，但同一钱包的连续账本只能有一个有效提交者。
