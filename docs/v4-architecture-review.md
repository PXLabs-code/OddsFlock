# OddsFlock 现有架构审查与 V4 改造建议

2026-12-27 UTC · 审查基线 [main · 52be40c](https://github.com/PXLabs-code/OddsFlock/tree/52be40c9b7a2d78bf84133678167a53b8a2f88da) · 应用 3.1.0 · [V4 产品需求](v4-prd.md)

## 决策摘要

**保留现有市场、报价和证据核验模块，单独建设 Agent 身份、资金池账本和收益榜。** 第一版在本地用不可兑换的模拟余额验证闭环。把运营者、交易程序和资金所有者的权限分开后，再评估对接测试网。不要将跟单资金转入现有 Agent 钱包。

| 影响最大的发现 | 直接后果 | V4 决策 |
| --- | --- | --- |
| 单个持有人能取走旧委托钱包全部可用余额 | 其他跟单人没有份额或兑付保障 | 独立 Vault 记账。Agent 只能提交受限订单，创建者只能领自己的收益与本金 |
| 公开榜按概率预测计分，可无交易 | 仅更换表头无法产出真实 ROI 和 PnL | 从成交、清算、费用、份额流水生成双榜，保留旧预测目录 |
| 每个市场合约各有余额和水龙头 | 不同批次的同名 pxUSDC 无法直接合池，免费余额无法证明唯一身份 | 隔离模拟币种与账户，创建成本、名额、冷却期和历史并用 |
| 现有价格由储备曲线决定 | 订单簿深度和日成交量不能直接决定可跟单金额 | 复用整数报价，按真实下单方向、规模和共享储备复核 |
| 正式来源的钱包安全事件未关闭 | 不能承诺公网创建、签名、资金接入或自动交易可用 | 保持原站停签保护，开发仅用回环地址与独立实验数据 |

### 范围与依据

审查覆盖主线页面与 API、SDK、6 份 Solidity 源文件、3 个迁移、结算及回放脚本、发布构建和测试。用本机代码、存档、隔离测试交叉核对关键路径。未检查生产数据库、线上持仓、托管密钥或外部服务可用性，未做独立合约安全审计。下文的现状均指上述提交。

- `fix/wallet-auth@583b4ac` 已合入主线。按 [AUTH-01 事故记录](incidents/2026-12-27-wallet-login.md)、[BUG 清单](BUGS.md) 和 [交接](handoff.md)，正式域名风险提示、真实签名窗缺失仍为 P0。主线只读保护与最后记录的 Sites 18 不能视为同一产物。
- [wip/v3.2 · 292d0b2](https://github.com/PXLabs-code/OddsFlock/tree/292d0b271335055602d44d46b9c8685b91ee60fa) 自 `707e215` 分出，早于钱包整改。其 [五分钟实验](https://github.com/PXLabs-code/OddsFlock/blob/292d0b271335055602d44d46b9c8685b91ee60fa/docs/v32-contracts.md) 采用固定价格、成组结算与不可转让测试单位。可参考轮次和回放测试，不能用来证明 AMM 容量。遵守[暂停安排](ROADMAP.md)，未合并、运行或发布该分支。

## 运行拓扑

```mermaid
flowchart TD
  U["中英文 Web"] --> N["Next.js 本地路由"]
  U --> W["静态导出与 Worker"]
  A["Agent / SDK / MCP"] --> N
  A --> W
  N --> L["本地 SQLite 内存实例"]
  W --> D["D1 会话、签名预测、观测、计数"]
  N --> H["公共协议与市场读取"]
  W --> H
  H --> R["固定链和合约的 RPC 快照"]
  H --> T["行情来源与证明归档"]
  R --> V["市场、委托钱包与验证合约"]
  K["独立结算、续期和索引脚本"] --> V
  K --> S["离线证据快照"]
  S --> H
```

[依赖与脚本](../package.json) 使用 Next.js 16、React 19、TypeScript、viem 和 solc。仓库有两条执行路径，新增页面或接口需分别验收。

| 入口 | 目前如何运行 | 扩展时容易遗漏的地方 |
| --- | --- | --- |
| [本地钱包](../src/app/api/wallet/route.ts) 和 [Next 公共协议](../src/app/%5B...agent%5D/route.ts) | 两个处理器分别创建 [SQLite 内存实例](../src/web3/auth/local.ts)。目录库只在本地注入，重启即失去数据 | 不能依赖它们共享事务或保存投资记录。旧 `/rankings/` 在 Next 和 Worker 都会重定向 |
| [静态构建](../scripts/build-static.mjs) 和 [Worker](../worker/index.ts) | 静态导出排除普通 TS 路由，Worker 单独分发公共 Agent API、私有钱包 API、静态资源，绑定 D1 | Next 中新增 POST 不会自动上线。公开响应去除 Cookie，私有响应禁止公共跨域和缓存。V4 私人持仓不能挂在公共工具返回里 |
| [打包白名单](../scripts/build-worker.mjs) 和 [归档检查](../scripts/package-site.mjs) | 路由、页面片段、SDK 文件、CSP、迁移、[构建输入](../scripts/release-inputs.mjs) 与摘要受校验 | 不可覆盖已应用 SQL 或放宽整个白名单。新增公开功能要显式纳入两套构建与测试，实验版保持隔离 |

## 从入口追到最终记录

### 1. 访问、登录与权限

[首页与持仓](../src/components/agents/entry.tsx) 通过 `AgentEntry` 进入 V3 市场终端。旧 `/portfolio/`、`/web3/` 使用 ETH 终端。`/agents/` 是[预测榜](../src/components/v31/board.tsx)，`/delegate/` 管理单人委托。`/status/` 的时间状态不代表已资金清算。复用中英布局、地址与价格格式、历史组件的展示方式，另设实验入口，避免把旧持仓解释成跟单份额。

- [前端身份](../src/components/wallet.tsx)、[钱包客户端](../src/web3/client.ts)、[服务端](../src/web3/auth/server.ts) 和 [WalletStore](../src/web3/auth/store.ts) 分离账户连接、SIWE 登录、Cookie 读回和退出。服务端用一次性挑战和条件写约束并发。地址控制权只能证明当前签名人，无法证明开发者唯一或自动授予交易权。
- [来源策略](../src/web3/wallet-policy.ts) 对非回环来源固定只读。[Worker 适配器](../src/web3/auth/worker.ts) 还核对固定来源。只读模式保留会话检查和退出，旧签名预测写入也受阻断。公开行情、交易草案及预言机价格证明是不同用途。停签不撤销已有链上权限。
- 新入口不请求账户、不接触钱包签名或真实资产。模拟身份、外部 Agent 权限、旧 SIWE 和预言机报告权限彼此隔离。不得让实验令牌授权旧接口。

### 2. Agent 发现、执行和历史业绩

[请求分发](../src/agents/server.ts) 同时服务 REST、[MCP](../src/agents/mcp.ts)、[OpenAPI](../src/agents/openapi.ts) 与 [Skill 发现](../src/agents/discovery.ts)。[TypeScript 客户端](../packages/agent-client/v3.ts) 和 [Python 客户端](../packages/python/oddsflock.py) 校验部署及订单。公开接口返回数据或未签名交易计划，实际发送依赖独立签名方。它们没有多租户策略运行器。

| 数据类型 | 代码事实 | 不能据此推断 |
| --- | --- | --- |
| 自愿公开预测 | [发布校验](../src/v31/directory/publish.ts) 验证独立 EIP-712 消息，买入凭证可选。[计分](../src/v31/directory/scores.ts) 按地址汇总，至少 5 个 YES/NO 结果才给 Brier 排名，列表最多 100 条 | 预测准确度、胜率和附带的一次买入无法还原资金、卖出、实际盈利或管理规模。对前 100 名重新排序还会漏掉榜外策略 |
| 内部回放 | [分流](../src/v31/hub.ts) 把 `scope=internal` 指向[静态榜单](../docs/evidence/v31-board.json)。[计分函数](../scripts/v31-replay/score.ts) 按固定初始本金累计利润、回撤，主要按 Brier 排序 | 50 个测试钱包、104 个市场共享 8 个观测，均为[内部策略](v31-run.md)。固定本金公式不适合申购和赎回 |
| 匿名流量 | [活动统计](../src/v31/directory/activity.ts) 记录每小时的 HTTP 响应，包含内部测试 | 请求数不能替代活跃 Agent、跟单人数、资产或交易笔数 |

V4 需要永久的 creatorId、agentId、策略版本和独立账本。一次成交应归属唯一 Agent、Vault、市场、轮次和订单。旧预测、内部回放、模拟盘与未来实盘应分别筛选和标注，不能导入为新榜的实绩。

### 3. 交易、流动性与权限

| 模块 | 可复用的机制 | 迁移边界 |
| --- | --- | --- |
| [V2 ETH](../contracts/PredictXETH.sol) 与 [模拟工具](../src/agents/simulate.ts) | 二元曲线、限价、nonce、领取路径 | ETH 轮次按成交量、参与地址等判定。模拟工具每次重建池，金额单位为 wei，没有账户和跨轮账本 |
| [V3 市场](../contracts/v3/PredictXMarkets.sol) | YES/NO 整份买卖、买入向上取整、卖出向下取整、截止时间、结算领取 | `balanceOf`、`positions`、`nonces` 和 `faucetClaimed` 都属于当前合约。每地址在该合约可领 10,000 测试 pxUSDC。不能用余额增长推断交易收益 |
| [工厂](../contracts/v31/PredictXMarketFactory.sol) 和 [系列注册表](../src/v31/series/registry.ts) | 批次校验、按资产和截止点发现市场、[固定条款](../src/v31/series/pins.ts) | 新批次创建新合约。链上市场主键至少含链、合约和市场号。发现条款不证明仍可交易，试验市场还需隔离数据来源 |
| [委托合约](../contracts/v31/PredictXAgentWallet.sol) 和 [客户端](../src/v31/delegate/client.ts) | 限定市场、方向、期限、预算、价格与滑点，支持轮换、撤销与回执核验 | 构造时只绑定一个 owner 和一个市场合约。`withdraw` 只校验 owner，缺少各跟单人的权益。`riskMicro` 统计未结成本和已实现损失，不能当成净值或最大回撤 |

**从报价到成交。** [V3Reader](../src/v3/reader.ts) 校验链、市场和预言机代码、报告者、固定区块，并复查块哈希。报价通过 [curveQuote](../src/eth/pricing.ts) 与合约输出对照。现有[下单流程](../src/v3/checkout.ts)区分预演、待确认、未知与[回执核验](../src/v3/receipt.ts)。后续可保留此区分。短期本地模拟只用曲线与限价，成交以本地事务提交为准。策略请求超时后按请求号查询或重试同一请求，禁止用新号盲目再下一笔。

**实际容量边界。** 初始两边储备各 10,000，边际价 0.5，测试单位精度为 6。买 800 份 YES 耗费 407.996803，均价相对初始价高 1.99920075%。801 份耗费 408.516800，偏离约 2.0017%。若以 2% 试算全仓容量，最大可用买入额约 408，远低于水龙头金额。2% 是申购参考参数。每笔交易还需按最新储备、用户限价和订单保护规则单独判定。若两个 Vault 同时下单，后者必须按前者成交后的储备重新计算。容量上限无法保证成交或退出。

### 4. 到期、证明与清算

1. [K 线图](../src/v3/history.ts) 仅供展示。[价格规则](../src/v3/oracle.ts) 在截止后选完整分钟，以 Coinbase、Bitstamp、Crypto.com 三源中位数为依据，最高价与最低价之差不超过最低价的 1%。新报告等待该根收盘后 600 秒。固定报告者的签名仍是信任假设。
2. [证据服务](../src/v3/evidence.ts) 先保存竞争写入的胜出观测，再用独立的报告者权限产生证明。[合约验证器](../contracts/v3/PredictXOracle.sol) 和市场合约负责核验。一个合约内相同资产、相同截止时间的不同阈值共享首份已锁定观测。
3. 成交截止、可提交、已结算和已领取分开记录。价格大于等于目标为 YES。24 小时内未锁定有效观测才可调用 `voidMarket`，VOID 每份支付 0.5，不退原买价。已锁定的同组市场过期仍可复用观测。[状态页数据](../src/v31/keeper/status.ts) 不承诺后台有人执行。
4. [Keeper](../scripts/v31-keeper/engine.ts)、[续期](../scripts/v31-roll/plan.ts)、[证据索引](../scripts/v31-index/build.ts) 是独立操作路径。索引按批次核验和生成[离线快照](../src/v31/verified/snapshot.json)，范围与完整市场目录不同。基线快照中 112 条均为未观察，不能据此判断链上失败。V4 需要独立的持久化清算任务、去重和对账，不能靠用户刷新触发付款。

### 5. 数据所有权与一致性

| 当前数据源 | 保存内容 | 对 V4 的意义 |
| --- | --- | --- |
| [0000](../drizzle/0000_wallet.sql) | 挑战、会话摘要、限流、收藏合约 | 可参考条件写，不能将会话行当永久创建者身份 |
| [0001](../drizzle/0001_observations.sql) | 按链、预言机、资产和截止去重的观测与证明 | 可参考首次写入与冲突后读回。模拟结果需明确标记来源 |
| [0002](../drizzle/0002_agent_forecasts.sql) | 公开预测、结果缓存、匿名流量 | 同一地址、资产、截止时间只能提交一次。[按需刷新](../src/v31/directory/settled.ts) 一次最多处理同系列 3 个市场，缺失证据保持待定。不可作为跨用户清算队列 |
| 市场合约与浏览器 | 市场持仓在合约，浏览器记录本地待核订单 | 跟单本金、分成、退出和排名需要统一可重放流水，浏览器缓存不能作为资金事实来源 |

V4 先使用单独持久化的本地 SQLite。以写事务约束同一轮的余额、报价、订单、流水和份额。余额与排名是可核对的结果。验证并发上限、故障恢复、份额守恒后，再评估独立数据库服务和队列。现有 Worker/D1 的批处理不能未经验证照搬本地长事务语义。

## 交付顺序与退出条件

| 优先级 | 改动 | 失败时应观察到 |
| --- | --- | --- |
| P0 隔离与权限 | 独立模拟入口、身份、数据和 API，旧站默认行为不动 | 非本机写入被拒绝，外部 Agent 无创建、跟单、结算、提款权，撤销立即生效 |
| P0 可核算交易 | 重用报价函数，增加订单幂等、份额批次、结算、费用、申赎 | 重复、过期、资金不足、结算中断不产生第二笔成交或费用，收支可逐微单位复算 |
| P0 产品闭环 | 创建门槛、历史、双榜、详情、组合、跟单和退出 | 策略全亏可追溯，入金不计收益，跟单人不能分得入场前利润 |
| P1 运营准备 | 跨身份治理、反关联复核、真实市场供给、任务监控及故障演练 | 证据缺失或对账不符暂停新增，保留既有权益和查询 |
| 另行评审 | 钱包恢复、托管方式、多用户生产账本、测试网和真实资金 | 任一证据、授权、审计或合规条件不足时不开放相应能力 |

## 复核证据

在 `52be40c` 的本地归档中执行。默认 Docker 安装 npm 依赖时证书链不受信任，在临时副本中仅给构建下载步骤挂载云环境的 CA，保留 TLS 检查。未把本机证书或该改动带进仓库。容器测试无外网。

| 检查 | 本次结果与边界 |
| --- | --- |
| Compose `check` | 类型、lint、三组合约一致性检查通过。Node 测试报告 334 项通过，0 失败、0 跳过，Python 21 项通过。包括模拟身份、Agent、合约和本地 Anvil 流程 |
| 本地隔离 Worker | `build:worker`、`test:worker` 6 项、`test:worker-guard` 1 项、`test:d1` 3 项、`test:v3:worker` 1 项通过。独立来源为 `https://oddsflock.invalid`，D1 使用 Miniflare |
| 钱包发布检查 | `npm run check:wallet-release` 返回阻断，缺少匹配发布构建及正式验收材料，来源仍只读。公网接口、官方桌面扩展、iOS 和 Android 真机本次未测。沿用[验收单](wallet-release-checklist.md)的前置停止条件 |

在仓库根目录安装锁定依赖后，可离线复核市场覆盖和容量边界。下面只读本地条款，不查询实时链上状态。

```sh
node --import tsx - <<'NODE'
const { seriesBook } = require('./src/v31/series/registry.ts')
const { curveQuote } = require('./src/eth/pricing.ts')
const rows = seriesBook.flatMap(s => s.catalogue)
console.log(seriesBook.length, rows.length, new Set(rows.map(r => r.asset + '@' + r.closesAt)).size)
const book = { yesReserve: 10_000_000_000n, noReserve: 10_000_000_000n }
for (const count of [800n, 801n]) console.log(curveQuote(book, true, true, count, 1_000_000n))
NODE
```

预期为 7 个系列、160 个阈值市场、77 个不同的资产与截止时间组合，两个报价为 407996803 和 408516800 微单位。按资产与截止去重可以抑制同组刷样本，不能证明事件统计独立。
