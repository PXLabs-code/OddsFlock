# OddsFlock V3.1 前台结算与复核

只适用于已发布在 Base Vibenet 的测试市场。开发网链号为 `84538453`，结算保证金是测试 pxUSDC，网络费以测试 ETH 支付。本工具不连接用户钱包，不领取头寸，不交易份额，不审批代币。每次显式运行一个有界前台进程，不安装后台服务或计划任务。

## 先盘点

使用 Linux、Node.js 24、已安装的仓库依赖。根目录执行以下命令。受信代理环境如有需要，可启用 Node 的 `NODE_USE_ENV_PROXY=1` 与 `NODE_USE_SYSTEM_CA=1`，保留 TLS 校验。

```sh
node --import tsx scripts/v31-keeper/index.ts
node --import tsx scripts/v31-keeper/index.ts --series v3 --markets 3-10

SCOPE='v3:3-10,btc-hour-a:1-25,eth-hour-a:1-25,btc-hour-b:1-25,eth-hour-b:1-25,daily:1-2,weekly:1-2'
node --import tsx scripts/v31-keeper/index.ts --scope "$SCOPE"
```

默认盘点原版全部 34 个市场。只读模式从版本库白名单选取合约，直接读取各批次同一区块的市场条款、担保余额、合约与预言机代码、签发账户、链时间及 gas 报价。跨批次区块可能不同，逐一输出高度和哈希。不调用行情签发 API，不打开账户，不创建本地日志。支持最多 12 个不重复批次、256 个市场，拒绝传入 RPC、合约地址或任意服务 URL。

每个 `inventory` 给出市场状态与下一次检查时间。`projection` 汇总测试 ETH 开销，单位为 wei。`first` 和 `shared` 以合约、资产和截止秒分组。V3 的历史回执分别约消耗 185917 和 78093 gas。按 2026-12-27 06:09 UTC 开发网报价 1.001 gwei，本次 112 个市场有 32 次首锁、80 次合约内共享，预计约 0.01221 测试 ETH，含上浮约 0.03044 测试 ETH。此估算不计可作废市场，实际值以新模拟及回执为准。

## 单次或指定结束时间

下列命令会在开发网上真实提交结算。选用其中一种。状态目录应在项目之外，放在当前用户专有的本地持久磁盘，绝对路径、权限 0700，不能是符号链接。全程只使用同一目录。默认路径为 `~/.local/state/predictx/keeper-v31`。

```sh
export PX_V31_KEEPER_STATE="$HOME/.local/state/predictx/keeper-v31"

node --import tsx scripts/v31-keeper/index.ts --series v3 --markets 3-10 \
  --execute-vibenet --ephemeral-faucet --once

node --import tsx scripts/v31-keeper/index.ts --scope "$SCOPE" \
  --execute-vibenet --ephemeral-faucet --until 2026-12-28T05:40:00Z
```

- `--once` 扫描一轮当时可操作的市场，最长 30 分钟。若全部仍在交易，输出 `remainingSeries` 与 `allResolved:false` 并结束。
- `--until` 使用未来 24 小时内、精确到秒的 UTC 时间。示例时间只适用于对应演练。当所选市场全部结束时提前退出。到时仍未完成则告警并非零退出。截止时不再签发新交易，已在途请求可能需要额外等待网络超时。
- `--ephemeral-faucet` 在内存中生成隔离账户。只有首个可操作任务通过核验后，才检查无代码、零余额、次数为零，并在本地原子预留后向固定 Vibenet 测试水龙头请求一次。响应不确定时只查余额，不重复 POST。须确认至少 0.04 测试 ETH 可用。私钥不输出、不落盘，进程退出后丢失，剩余测试 ETH 无法取回。
- 另可用 `--key-fd3`。由受信父进程传入隔离、已预存开发网测试 ETH 的专用账户，公开地址放 `PX_V31_KEEPER_ADDRESS`，私钥只通过匿名管道或套接字 FD 3 传入一行 `0x` 开头的 32 字节十六进制内容并立即关闭。请勿使用用户钱包、主网密钥、预言机密钥或明文文件。二选一，禁止使用命令行或环境变量传递私钥。
- 默认不作废。额外加 `--allow-void` 才允许在超过截止时间 24 小时、无同组锁价且再次模拟成功时调用 `voidMarket`。已存在共享价格时仍执行 `settle`。

## 核验链路

1. 使用 `src/v31/keeper/status.ts` 的 `keeperSnapshot` 把经过验证的市场簿投影为 `open → waiting → eligible → resolved`。同组锁价后其他市场进入 `shared`。未锁价过期可进入 `voidable → void`。实际观察可能跨越多个状态。`eligible` 仅表示达到时间条件。
2. 首锁须等待首根完整 UTC 分钟 K 线收盘再等 600 秒，同时检查墙钟与链上时间。原版使用 `/api/v3/oracle/`，其他版本使用 `/api/v31/series/{slug}/oracle/`。SDK 核验签发账户、EIP-712 域、观察时刻、报价与来源。执行器独立核对参考区块并重新抓取 Coinbase 两个时间窗口、Bitstamp 和 Crypto.com Exchange 的同分钟 USD 数据。三家原价都须一致。任一来源修订即暂停该组，保留差异，不因为中位数或结果相同就自动放行。
3. 同一链、预言机、资产与截止时刻的签名哈希及价格持久绑定。即使日市场和周市场使用相同证明，也须各自独立核验首锁并分别发送交易。同一合约已锁价后，只使用链上核验的来源市场和 `0x` 空证明，避免历史修订改写既定结果。
4. 仅从本地已知 ABI 构建零转账的 `settle` 或显式允许的 `voidMarket`。用新的 RPC 快照重做模拟、检查余额与 nonce，再检查序列化交易的链号、目的地址、签名者、费用和 calldata。单笔 gas 上限为 300000，费用上限 4 gwei。gas 预留为估算的 120% 向上取整加 5000，单价上限为报价两倍加 0.001 gwei。每个发送账户在同一日志中已用和待确认合计最多花费 0.04 测试 ETH。
5. 广播前持久记录预期哈希，最多一次发送。直接检查至少两次确认、包含区块与交易序号、发送方、方法、参数、gas、事件、结果及证明哈希。开发网两次确认无法排除之后的重组。首轮或数据源暂时不可用时，前台模式限速退避重查。`ORACLE_FORK`、账单冲突及交易目标异常会停止执行。

## 监控、接管和独立验收

标准输出是按行 JSON，标准错误为脱敏告警。不应将整个状态目录上传。使用同一 `PX_V31_KEEPER_STATE` 运行 `--review`，可在执行器运行时只读查看状态差异、每次变化所在区块、原哈希、费用、最近告警及行情修订前后价格和结果。状态差异只记录已读取的数据，未观察到的中间状态不会补写。

```sh
node --import tsx scripts/v31-keeper/index.ts --scope "$SCOPE" --review
node --import tsx scripts/v31-keeper/index.ts --scope "$SCOPE" --reconcile
node --import tsx scripts/v31-keeper/index.ts --verify-report "$REPORT_FILE"
```

- `Ctrl+C`、`SIGTERM` 或状态目录下的 `STOP` 文件可停止进程。停止不会撤销已广播的交易。空闲时每 15 秒内检查一次，在申请测试币、签名和广播前也会检查。
- SQLite 使用 WAL、FULL 同步、进程租约、单一待确认交易和按市场、账户 nonce 的唯一约束。租约失效需等 180 秒再接手。仅保证共享同一私有本地目录的进程间互斥，不提供跨主机分布式锁。
- 确认原进程已停并移除停止标记后，`--reconcile` 用原范围核查待确认哈希并补写已完成组的报告，不读取私钥、不申请测试币、不广播。若只有预留记录且链上哈希未出现，可能是网络超时，也可能在广播前崩溃。不要删除日志或自动重发，应由操作员独立查原始哈希、账户 nonce 和市场状态。需接管其他市场时，先确认没有待处理交易，再使用已预存费用的独立 FD 3 账户。已预留过水龙头的相同市场不能重复申请。
- 每组已选市场全部结算后，`reports/` 下原子生成一份可独立发布的 JSON。它只含公开的链号、合约、市场条款、区块、结果、证明哈希、交易哈希和费用。`--verify-report` 无需本地日志或钱包，按仓库白名单复查历史状态与回执。非本进程提交的市场可能仅有状态证据，`observedOnly` 大于零时严格验收会以 `PARTIAL_RECEIPT_COVERAGE` 非零退出。历史区块被 RPC 裁剪时同样不能判为通过。
- `PENDING_DO_NOT_RESEND` 仅查原哈希。`SOURCE_UNAVAILABLE`、`VENUE_REVISED` 或 `OUTCOME_CHANGED` 应人工复查同分钟历史数据。`FEE_CAP`、`BUDGET_EXCEEDED` 和 `NONCE_CHANGED` 需要人工核查费用和账户隔离。遇到 `LOCK_MISMATCH`、`ORACLE_FORK` 或 `RECEIPT_MISMATCH` 应冻结操作并从独立节点复核。
- 当前信任边界包括固定开发网 RPC、单个受控测试签发方和交易所公开数据。该版本没有去中心化预言机容错或主网资金保障，不用于真实资产。

## 本地回归

```sh
node --import tsx --test tests/v31-keeper/*.test.ts
```

隔离链仅监听 `127.0.0.1`，链号 `31337`。使用归档行情、临时 EOA 和真实合约字节码，覆盖首次锁价、共享结算、行情修订拒绝、广播后失联、重启、并发排重、收费上限、状态差异、报告防篡改、过期作废和人工停止。测试不依赖公网钱包或测试水龙头。

## English operator notes

Use Node.js 24 on Linux. Running `node --import tsx scripts/v31-keeper/index.ts` with no flags inspects the 34 original markets over the pinned RPC. `--scope` selects explicit ranges in the static series registry. Public execution requires `--execute-vibenet`, one credential source and either `--once` or a future UTC `--until` within 24 hours. This is a bounded foreground process. There is no background service. Only testnet `settle` calls are enabled by default. `--allow-void` separately permits `voidMarket` when 24 hours have elapsed and no price was locked.

The first settlement waits for the complete UTC minute and another 600 seconds. It checks the signed archive against three exchange prices, including a second Coinbase window. A single changed price blocks that group. Other thresholds on the same contract reuse its verified on-chain lock. An independent wallet may supply a one-time key on a private FD 3 pipe with `--key-fd3` and the expected public address in `PX_V31_KEEPER_ADDRESS`. The alternative `--ephemeral-faucet` uses one disposable in-memory account and a single test faucet request. Never pass keys in command-line arguments or environment variables.

Keep the private state directory on local storage with permissions 0700. Each sender is limited to 0.04 test ETH. A transaction hash is committed before the single broadcast attempt. On an uncertain response, check the original hash. Never delete the journal or automatically resend. `--review` reads local transitions, receipt status and price revisions. After stopping the previous process, `--reconcile` checks pending receipts without a signing account. `--verify-report FILE` independently checks a public group report and requires complete receipt coverage. Keep the private journal and wallet material out of public artifacts.
