# OddsFlock V3.1 公开结算证据索引

站点从 `src/v31/verified/index.ts` 读取 `verifiedSnapshot`。公开地址常量 `evidencePath` 为 `/evidence/v31.json`。快照是离线构建的只读结果，按市场编号和已核验批次排序。生成器没有签发、水龙头、交易发送、修改市场白名单或部署站点的功能。

## 范围与判定

基础范围为原版 #3–10、四份 25 市场的小时合约、`daily` 与 `weekly` 各 #1–2，共 112 个市场。核验两份小时续期合约后追加 UTC 20:00 的 10 个市场。两份周续期合约在 `rolls` 中展示，它们在 2027-01-04 才截止，不计作本轮已结算市场。

| 字段                           | 含义                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------- |
| `asOf`                         | 已核验交易的最后一个入块 UTC 秒。尚无交易证据时为 `null`                     |
| `totals` 与 `series[].counts`  | 分别记录总计和每批的预期数量、已确认结算、首锁、共享、作废、链上失败及未观察 |
| `eligibleAt`                   | 首根完整 UTC 分钟 K 线的收盘时刻再加 600 秒                                  |
| `confirmedAt`、`block`、`hash` | 收到规定确认数后复核的交易入块 UTC 秒、十进制区块高度字符串和交易哈希        |
| `delaySeconds`                 | 仅对成功结算记录入块时间减 `eligibleAt`。不使用操作者本地收据查询时间        |
| `priceE8`、`proofHash`         | 合约已锁定的 USD 价格乘 100000000 后的十进制字符串，以及原始证明哈希         |
| `sourceMarketId`               | 该合约同一资产和截止秒的首锁市场编号。与当前编号相同表示首锁                 |
| `rolls`                        | 已重新核验的工厂交易、合约、来源市场和证明哈希                               |

状态 `confirmed` 指已验证的 YES 或 NO 结算。`first + shared = confirmed`。`voided` 为有明确作废回执的市场。`failed` 仅指用 RPC 核验过的链上回滚。网络超时、缺失交易、等待确认、已截止但尚无有效证据及单纯读到终态的市场，都保持 `unobserved`。前端不应把 `closesAt` 已过去解释为交易成功。四类状态总计等于 `expected`。

## 无需仓库的独立复核

[公开只读示例](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/pilot.md) 可在已审阅的 `v3.mjs` 中调用 `inspectSettlement(snapshot, slug, marketId)`。本地固定清单指定合约、链和节点。只有回执、市场、入块时间、确认深度、事件、最终价格和签名证明都通过，才返回该笔回执及首次锁价的回执。共享记录还会核对同系列的原始价格来源。此检查不证明整个文件中的其余内容正确，仍依赖可信节点及报告者。

站点的 `measurements.assetCutoffs` 按标的和截止秒去重。相同价格在两个合约分别首锁也只算一个观测。P50 和 P95 从已确认 YES 或 NO 的 `delaySeconds` 按最近秩计算，没有样本时为 `null`。该时间不含交易截止至允许签发的等待时间。统计不能替代独立策略或用户的样本量。

```sh
# 核对已部署文件、聚合统计、合约清单、实时市场及每个有结果的合约的最近证明
npm run verify:v31:site

# 对已归档的每笔确认记录和锁价逐一检查
npm run verify:v31:site -- --all-receipts

# 本轮最终验收同时要求 122 笔确认、34 笔首锁、88 笔共享、32 个标的与截止时间组合、
# 4 个续期批次、180 个市场、9 步钱包演练和历史回放的完整性
npm run verify:v31:site -- --require-complete
```

前两种命令只核对发布时的范围，允许有未观察条目。此时输出 `site_snapshot_verified`。最后一种若有缺失将非零退出，只有达到全部条件才输出 `site_complete`。以上命令检查从公网站点获得的响应。需独立复核整个索引时，仍需按下文从原始回执重新构建。

## 生成和复核

从仓库根目录使用 Node.js 24。初始快照是 112 条未观察状态，所有交易字段均为空。只有初次交付空快照时使用以下核对命令。

```sh
node --import tsx scripts/v31-index/index.ts --empty --expected 112 --check
```

实际归档前，先准备 [主结算报告](v31-keeper.md)、[续期证书](v31-roll.md) 和独立的 20:00 小时组结算报告。主进程、续期进程、新小时组结算进程分别使用独立状态目录。续期进程只读取主结算已完成的组。新小时组进程须在续期证明已核验、相应白名单已经追加、站点已加载新批次后启动，并仅选择以下两个新增合约。

```sh
MAIN="$HOME/.local/state/predictx/keeper-v31"
ROLL="$HOME/.local/state/predictx/roll-v31"
EXTRA="$HOME/.local/state/predictx/keeper-hour20-v31"

PX_V31_KEEPER_STATE="$EXTRA" node --import tsx scripts/v31-keeper/index.ts \
  --scope btc-hour-20261227-20:1-5,eth-hour-20261227-20:1-5
```

上面的命令仅盘点。若要在开发网单独结算新小时组，请按结算说明选择明确的执行模式。原进程不会热加载后来生成的合约白名单。

构建器默认预览，`--write` 才原子更新 `src/v31/verified/snapshot.json`。`--check` 会把当次重新验证的结果与提交的文件逐字节比较，二者互斥。`--keeper` 和 `--roll` 可以传入一个 JSON 文件或报告目录，可多次使用。请勿传入包含数据库、广播预留文件或其他非报告内容的目录。

```sh
node --import tsx scripts/v31-index/index.ts --keeper "$MAIN/reports" --expected 112

node --import tsx scripts/v31-index/index.ts \
  --keeper "$MAIN/reports" --keeper "$EXTRA/reports" --roll "$ROLL/reports" \
  --expected 122 --require-complete --write

node --import tsx scripts/v31-index/index.ts \
  --keeper "$MAIN/reports" --keeper "$EXTRA/reports" --roll "$ROLL/reports" \
  --expected 122 --require-complete --check
```

中途归档时移除 `--require-complete`，只提供已经存在的目录。完整归档要求每份已经追加到静态白名单的演练续期合约都有对应证书和来源结算证据。显式选择基础范围时可单独核对 112 个市场，即使后来已经追加续期合约。`--require-complete` 要求基础批 32 次首锁、80 次共享。扩展至 122 个市场时要求 34 次首锁、88 次共享以及 4 笔工厂续期交易。没有证据时不能用空文件替代。已公开的收据不能被普通重建静默覆盖或撤回。

## 单独导出基础阶段

指定 `--expected 112` 时只输入原主进程的报告，不传续期证书。`--json` 把精简快照写至标准输出，进度信息写至标准错误。即使站点已经展示 122 个市场，也能单独复核基础 112 个市场，公开的完整快照保持不变。若命令非零退出，请丢弃重定向产生的空文件。

```sh
node --import tsx scripts/v31-index/index.ts --keeper "$MAIN/reports" \
  --expected 112 --require-complete --json > "$MAIN/base-112.json"
```

## 有失败或尚未组成完整批次

可选参数 `--review FILE` 接受结算程序 `--review` 的原始 JSON Lines 输出。它可补充整组尚未出报告的已确认或失败交易。生成器仅提取交易关联信息，重新读取开发网交易与事件。没有有效回执的行不进入已确认计数。请勿将操作者本地的运行历史文件作为公开快照发布。

```sh
PX_V31_KEEPER_STATE="$MAIN" node --import tsx scripts/v31-keeper/index.ts \
  --scope v3:3-10,btc-hour-a:1-25,eth-hour-a:1-25,btc-hour-b:1-25,eth-hour-b:1-25,daily:1-2,weekly:1-2 \
  --review > "$MAIN/history.jsonl"

node --import tsx scripts/v31-index/index.ts --review "$MAIN/history.jsonl" --expected 112
```

生成器只读取已固定的 Vibenet RPC。它会复查市场条款、运行时代码、链上签名与事件、实际包含区块、至少两次结算确认以及至少三次续期确认。相同市场重复的相同证据仅计一次。冲突证据、错误区块、未核准批次、失效的源交易、RPC 不可用或缺失历史区块会使验证失败并保留原快照。不会重新向交易所请求历史报价，不因后来修订的 K 线重写既有合约结果。

生成器不会上传文件或刷新现有站点。发布新快照需要另行构建并部署站点。开发网交易仍受链重组和 RPC 可信度限制。

## 归档耗时与限流

每份结算报告只使用一个经过核验的链头。报告区块的市场状态和第二次入块读取每次最多合并五项，仍逐笔核验交易、事件、签名或共享来源、确认数、交易所在区块与当前状态。每笔回执读完后复查链头，组末再核对报告区块和链头。链头过期、重组或临时读取失败时，重新核验受影响的整组。结果按输入顺序合并。

结算报告最多两组并发，历史记录与续期证书保持串行。底层只读客户端有自己的重试。归档层收到限流错误后，通知同轮另一组在下一次检查时停下，等待本轮结束，之后串行执行。`read_cooldown` 会输出等待秒数。等待至少 10 秒，并采用本轮最长的 `Retry-After`，支持秒数与 HTTP 日期。上游要求超过 300 秒时停止，等指定时间过去后再运行。每组最多尝试三次，因另一组暂停而中断的读取不占次数。进度事件不代表已落盘。所有输入都核验成功并通过指定范围与完整性检查后，`--write` 才用一个完整文件原子替换原快照。

隔离链上，同一合约的一次首锁和四次共享结算共用 50 个 JSON-RPC 方法调用，经现有批处理发出 32 个本机 HTTP 请求。按 22 份五笔报告和 12 份单笔报告计算，122 笔正常路径预计需 1,316 个方法调用，原流程约为 2,564 个。这项估算不含续期证书、额外历史、重试和发布耗时。`--check` 会重新执行核验。应为每次核验单独预留时间，公网用时受 RPC 延迟和限流影响。

## 离线及隔离链测试

```sh
node --import tsx --test tests/v31-index/*.test.ts
```

测试覆盖稳定排序、112 和 122 的范围、未观察与失败语义、同一市场的重复凭证、入块时间、回滚交易、错误区块识别、公开历史保护和完整验收门槛。隔离链只连接 `127.0.0.1`，链号 `31337`。

## English release guide

The site can serve the static snapshot at `/evidence/v31.json`. Its format is `predictx-verified/1`. All timestamps are UTC seconds. A price in `priceE8` is a decimal string representing dollars multiplied by 100,000,000. The snapshot carries no wallet key, signed transaction bytes, private journal path or local error text.

The verifier reads the pinned Base Vibenet RPC. It confirms the original market terms, bytecode, signed price lock, events, actual inclusion block and receipt. It also rebuilds each factory certificate and compares it with the pinned destination contract and the verified source transaction. No venue is asked to reprice historical observations. The RPC must retain the relevant historical blocks and state. Chain reorganizations and reliance on a single test reporter remain risks.

- `confirmed` counts only verified YES or NO settlements. `first` counts the first lock per contract, asset and cutoff. `shared` counts subsequent settlements using that lock.
- `voided` records a verified cancellation. `failed` requires a reverted on-chain transaction. `unobserved` covers everything without a verified receipt, including pending jobs. Reaching a trading deadline never implies success.
- `eligibleAt` is the end of the first complete UTC minute plus 600 seconds. `confirmedAt` is the inclusion timestamp after the confirmation threshold is met. `delaySeconds` measures inclusion latency for verified YES and NO results only. `asOf` is the latest verified inclusion, or `null` for an empty release.

Use Node.js 24 from the project root. Each `--keeper` or `--roll` argument takes one report file or a directory of JSON reports. Optional `--review FILE` consumes the keeper's JSON Lines history to verify partial groups or reverted transactions. Local history must stay private. The following commands assume `MAIN`, `ROLL` and `EXTRA` are the separate state directories shown above.

```sh
# Export the 112 original markets independently, including after rollover.
node --import tsx scripts/v31-index/index.ts --keeper "$MAIN/reports" \
  --expected 112 --require-complete --json > "$MAIN/base-112.json"

# Write the complete release only after all required transactions verify.
node --import tsx scripts/v31-index/index.ts --keeper "$MAIN/reports" \
  --keeper "$EXTRA/reports" --roll "$ROLL/reports" \
  --expected 122 --require-complete --write

# Rebuild the projection in memory and compare it byte for byte.
node --import tsx scripts/v31-index/index.ts --keeper "$MAIN/reports" \
  --keeper "$EXTRA/reports" --roll "$ROLL/reports" \
  --expected 122 --require-complete --check
```

The base acceptance requires 32 first locks and 80 shared settlements. The expanded acceptance requires 34 first locks, 88 shared settlements and four verified rollover transactions. The ten weekly markets created for January 4 are future markets, excluded from settlement counts. Omit `--require-complete` for an interim release. A failed check leaves the previous snapshot intact. `--write` changes only the repository snapshot. Publication and deployment are separate operations.

### Verification cost and rate limits

Up to two settlement reports run concurrently. Each report uses a single verified chain head, checks every transaction and rechecks the head after every receipt. Historical market reads and independent second inclusion reads use batches of up to five. History and rollover checks remain sequential. A stale head or a reorganization invalidates the group. No intermediate group is published.

If the transport passes a rate limit to the indexer, the sibling stops at its next checkpoint. After both reads finish, the indexer honors the longest `Retry-After` with a ten-second minimum, then runs serially. Values over five minutes stop the run. Wait the indicated time before retrying. A group gets at most three attempts, excluding interruptions caused by its sibling.

One local five-receipt report used 50 RPC method calls in 32 loopback HTTP requests. The estimated 122-receipt path uses 1,316 method calls across 34 reports, excluding rollovers, additional histories, retries and deployment. Budget separately for a fresh `--check` pass. Public network latency may vary.
