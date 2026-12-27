# OddsFlock 现有架构审查与 V4 改造建议

2026-12-27 UTC · 审查基线 [main · 52be40c](https://github.com/PXLabs-code/OddsFlock/tree/52be40c9b7a2d78bf84133678167a53b8a2f88da) · 应用 3.1.0 · [V4 产品需求](v4-prd.md)

## 决策摘要

**将 OddsFlock 定位为 Polymarket 上的 Agent 业绩发现与跟投入口。** 现有 V3.1 以测试网市场、预测发布和钱包操作为中心。新入口读取 Polymarket 的公开数据，独立登记策略、统计收益、排名并收集跟投意向。独立 Vault 的会计设计单列，当前不持有资金。旧系统保留以便核查历史与回归，V4 不创建预测市场。

### 可以直接用什么，哪些要改

基线 `src` 下 150 个受版本管理的文件中，`app` 24 个、`components` 46 个、`agents` 9 个、`eth` 8 个、`v3` 21 个、`v31` 32 个、`web3` 9 个、`lib` 1 个。检查 `src`、`packages`、`scripts`、`worker` 与测试后未发现现成的 Polymarket 接入。最小改造路径如下。

| 处理 | 涉及模块 | 结论与实施边界 |
| --- | --- | --- |
| 直接复用 | [Next 配置](../next.config.ts)、React、字体与图标、TypeScript、[开发容器](../Dockerfile.dev)、[Playwright](../playwright.config.ts) | 复用构建工具、中英切换和响应式经验。新增只在 Node 本机启用的入口，用现有测试框架保护旧路由 |
| 局部重构 | [全局布局](../src/app/layout.tsx)、[首页](../src/app/page.tsx)、[双语入口](../src/app/en/page.tsx) | 将钱包 Provider 与发现入口隔离。`/v4/` 单独验证，原路径继续服务旧功能。复制布局不会带来策略业绩数据 |
| 新建数据层 | 外部公开读、规范化、短缓存和收益计算 | 固定 [Polymarket Data API v2](https://docs.polymarket.com/api-reference/data-api/overview)，显式校验地址、窗口、分页与数值。将缺失和零分开，对同一地址复用请求。上游故障不覆盖本地登记 |
| 新建业务层 | Agent 目录、创建者历史、跟投意向 | 持久化独立 SQLite，唯一地址、冷却、数量和幂等由服务端验证。不得复用测试网钱包会话作为真实归属证明。金额仅表达意向 |
| 保留隔离 | `src/eth`、`src/v3`、`src/v31`、合约、预言机、Keeper、原 SDK 和 MCP | 旧协议与证据仍可复核。V4 不引入其报价、模拟币、清算、代签、交易脚本或 Brier 排名，也不向旧公共 API 暴露个人意向 |
| 仅做设计 | 单 Agent 独立 Vault、份额、容量和分成 | 公开收益、仓位和榜单数据缺少完整现金与外部资金流，无法对账。真实资金需独立授权和可信的账务数据源 |

### 主要风险

| 影响最大的发现 | 直接后果 | V4 决策 |
| --- | --- | --- |
| 旧委托钱包持有人能取走全部可用余额 | 其他资金提供人没有份额或兑付保障 | V4 不接入旧委托钱包。未来授权、资产归属和出金必须分离 |
| 旧榜按预测准确度计分，允许无交易预测 | 调换表头无法产生实绩 | 盈利用 Polymarket 周期 PnL，已平仓成本收益率独立列示，公开交易者和登记 Agent 分榜 |
| 旧合约发放测试 pxUSDC | 余额不能证明身份或实际投入 | 去重公开地址，保留归档，地址所有权与自动化身份需另行核验 |
| 旧价格由储备曲线决定 | 旧曲线不能表示 Polymarket 的可成交深度 | 旧报价、价格影响参数和市场容量不能移植。未来 Vault 只看外部真实订单簿及可核验的成交能力 |
| 正式来源的钱包安全事件未关闭 | 真实登录、签名与资金接入缺少验收 | 当前只读公开数据，本机登记不触发钱包，保持原站停签 |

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
| [静态构建](../scripts/build-static.mjs) 和 [Worker](../worker/index.ts) | 静态导出排除普通 TS 路由，Worker 单独分发公共 Agent API、私有钱包 API、静态资源，绑定 D1 | Next 中新增 POST 不会自动上线。公开响应去除 Cookie，私有响应禁止公共跨域和缓存。V4 私人意向不能挂在公共工具返回里 |
| [打包白名单](../scripts/build-worker.mjs) 和 [归档检查](../scripts/package-site.mjs) | 路由、页面片段、SDK 文件、CSP、迁移、[构建输入](../scripts/release-inputs.mjs) 与摘要受校验 | 不可覆盖已应用 SQL 或放宽整个白名单。新增公开功能要显式纳入两套构建与测试，实验版保持隔离 |

## 从入口追到最终记录

### 1. 访问、登录与权限

[首页与持仓](../src/components/agents/entry.tsx) 通过 `AgentEntry` 进入 V3 市场终端。旧 `/portfolio/`、`/web3/` 使用 ETH 终端。`/agents/` 是[预测榜](../src/components/v31/board.tsx)，`/delegate/` 管理单人委托。`/status/` 的时间状态不代表已资金清算。复用中英布局、地址与价格格式、历史组件的展示方式，另设实验入口，避免把旧持仓解释成跟单份额。

- [前端身份](../src/components/wallet.tsx)、[钱包客户端](../src/web3/client.ts)、[服务端](../src/web3/auth/server.ts) 和 [WalletStore](../src/web3/auth/store.ts) 分离账户连接、SIWE 登录、Cookie 读回和退出。服务端用一次性挑战和条件写约束并发。地址控制权只能证明当前签名人，无法证明开发者唯一或自动授予交易权。
- [来源策略](../src/web3/wallet-policy.ts) 对非回环来源固定只读。[Worker 适配器](../src/web3/auth/worker.ts) 还核对固定来源。只读模式保留会话检查和退出，旧签名预测写入也受阻断。公开行情、交易草案及预言机价格证明是不同用途。停签不撤销已有链上权限。
- 新入口不请求账户、不接触钱包签名或真实资产。演示身份与旧 SIWE 隔离。只向固定官方来源发送查询所需的公开地址和筛选项，绝不发送本机身份、意向金额或 Cookie。

### 2. Agent 发现、执行和历史业绩

[请求分发](../src/agents/server.ts) 同时服务 REST、[MCP](../src/agents/mcp.ts)、[OpenAPI](../src/agents/openapi.ts) 与 [Skill 发现](../src/agents/discovery.ts)。[TypeScript 客户端](../packages/agent-client/v3.ts) 和 [Python 客户端](../packages/python/oddsflock.py) 校验部署及订单。公开接口返回数据或未签名交易计划，实际发送依赖独立签名方。它们没有多租户策略运行器。

| 数据类型 | 代码事实 | 不能据此推断 |
| --- | --- | --- |
| 自愿公开预测 | [发布校验](../src/v31/directory/publish.ts) 验证独立 EIP-712 消息，买入凭证可选。[计分](../src/v31/directory/scores.ts) 按地址汇总，至少 5 个 YES/NO 结果才给 Brier 排名，列表最多 100 条 | 预测准确度、胜率和附带的一次买入无法还原资金、卖出、实际盈利或管理规模。对前 100 名重新排序还会漏掉榜外策略 |
| 内部回放 | [分流](../src/v31/hub.ts) 把 `scope=internal` 指向[静态榜单](../docs/evidence/v31-board.json)。[计分函数](../scripts/v31-replay/score.ts) 按固定初始本金累计利润、回撤，主要按 Brier 排序 | 50 个测试钱包、104 个市场共享 8 个观测，均为[内部策略](v31-run.md)。不能冒充 Polymarket 收益 |
| 匿名流量 | [活动统计](../src/v31/directory/activity.ts) 记录每小时的 HTTP 响应，包含内部测试 | 请求数不能替代活跃 Agent、跟单人数、资产或交易笔数 |

V4 用创建者、Agent 永久编号和公开策略地址区分主体，地址使用小写标准化。每个地址只登记一次。不得把公开交易者自动认作机器人，或把注册前的盈利自动归因于当前版本的算法。

### 3. 交易、流动性与权限

| 模块 | 原有机制 | 迁移边界 |
| --- | --- | --- |
| [V2 ETH](../contracts/PredictXETH.sol) 与 [模拟工具](../src/agents/simulate.ts) | 二元曲线、限价、nonce、领取路径 | ETH 轮次按成交量、参与地址等判定。模拟工具每次重建池，金额单位为 wei，没有账户和跨轮账本 |
| [V3 市场](../contracts/v3/PredictXMarkets.sol) | YES/NO 整份买卖、买入向上取整、卖出向下取整、截止时间、结算领取 | `balanceOf`、`positions`、`nonces` 和 `faucetClaimed` 都属于当前合约。每地址在该合约可领 10,000 测试 pxUSDC。不能用余额增长推断交易收益 |
| [工厂](../contracts/v31/PredictXMarketFactory.sol) 和 [系列注册表](../src/v31/series/registry.ts) | 批次校验、按资产和截止点发现市场、[固定条款](../src/v31/series/pins.ts) | 新批次创建新合约。链上市场主键至少含链、合约和市场号。发现条款不证明仍可交易，试验市场还需隔离数据来源 |
| [委托合约](../contracts/v31/PredictXAgentWallet.sol) 和 [客户端](../src/v31/delegate/client.ts) | 限定市场、方向、期限、预算、价格与滑点，支持轮换、撤销与回执核验 | 构造时只绑定一个 owner 和一个市场合约。`withdraw` 只校验 owner，缺少各跟单人的权益。`riskMicro` 统计未结成本和已实现损失，不能当成净值或最大回撤 |

**从报价到成交。** [V3Reader](../src/v3/reader.ts) 校验链、市场和预言机代码、报告者、固定区块，并复查块哈希。报价通过 [curveQuote](../src/eth/pricing.ts) 与合约输出对照。现有[下单流程](../src/v3/checkout.ts)区分预演、待确认、未知与[回执核验](../src/v3/receipt.ts)。新入口仅复用对未知状态的显式处理，不调用这些订单相关模块。

**旧市场的容量边界。** 初始两边储备各 10,000，边际价 0.5，测试单位精度为 6。买 800 份 YES 耗费 407.996803，均价相对初始价高 1.99920075%。801 份耗费 408.516800，偏离约 2.0017%。若以 2% 试算全仓容量，最大可用买入额约 408，远低于水龙头金额。这是旧合约报价的校验向量。用它估算 Polymarket 跟投资金上限会得出错误结论。

### 4. 到期、证明与清算

1. [K 线图](../src/v3/history.ts) 仅供展示。[价格规则](../src/v3/oracle.ts) 在截止后选完整分钟，以 Coinbase、Bitstamp、Crypto.com 三源中位数为依据，最高价与最低价之差不超过最低价的 1%。新报告等待该根收盘后 600 秒。固定报告者的签名仍是信任假设。
2. [证据服务](../src/v3/evidence.ts) 先保存竞争写入的胜出观测，再用独立的报告者权限产生证明。[合约验证器](../contracts/v3/PredictXOracle.sol) 和市场合约负责核验。一个合约内相同资产、相同截止时间的不同阈值共享首份已锁定观测。
3. 成交截止、可提交、已结算和已领取分开记录。价格大于等于目标为 YES。24 小时内未锁定有效观测才可调用 `voidMarket`，VOID 每份支付 0.5，不退原买价。已锁定的同组市场过期仍可复用观测。[状态页数据](../src/v31/keeper/status.ts) 不承诺后台有人执行。
4. [Keeper](../scripts/v31-keeper/engine.ts)、[续期](../scripts/v31-roll/plan.ts)、[证据索引](../scripts/v31-index/build.ts) 是独立操作路径。索引按批次核验和生成[离线快照](../src/v31/verified/snapshot.json)，范围与完整市场目录不同。基线快照中 112 条均为未观察，不能据此判断链上失败。V4 直接读取官方数据，不运行上述脚本，也不根据外部榜单向任何人付款。

### 5. 数据所有权与一致性

| 当前数据源 | 保存内容 | 对 V4 的意义 |
| --- | --- | --- |
| [0000](../drizzle/0000_wallet.sql) | 挑战、会话摘要、限流、收藏合约 | 可参考条件写，不能将会话行当永久创建者身份 |
| [0001](../drizzle/0001_observations.sql) | 按链、预言机、资产和截止去重的观测与证明 | 可参考首次写入与冲突后读回。Polymarket 使用独立来源和时间戳 |
| [0002](../drizzle/0002_agent_forecasts.sql) | 公开预测、结果缓存、匿名流量 | 同一地址、资产、截止时间只能提交一次。[按需刷新](../src/v31/directory/settled.ts) 一次最多处理同系列 3 个市场，缺失证据保持待定。不可作为跨用户清算队列 |
| 市场合约与浏览器 | 旧市场持仓在合约，浏览器记录本地待核订单 | 外部交易历史取自官方数据。意向写入独立数据库，不写成投资本金 |

### V4 目标数据流

```mermaid
flowchart LR
  U["本机发现页、详情页"] --> H["Next 本机 API"]
  H --> L["SQLite 登记、关注、意向"]
  H --> B["聚合和独立排名"]
  B --> R["固定来源、缓存、超时、分页"]
  R --> P["Polymarket 公开 Data API v2"]
  U --> X["外链查看 Polymarket 公开主页"]
```

官方 [v2 迁移说明](https://docs.polymarket.com/migrate/data-api-v1-to-v2) 区分普通投资组合读取和账务导出。`leaderboard`、`positions`、`user-pnl` 只能支持观察和统计。缺少完整现金、费用、未结负债和资金进出证据时不能生成可兑付净值。仓库中现有的签名预测表、浏览器缓存与 D1 都不承担此职责。

## 交付顺序与退出条件

| 优先级 | 改动 | 失败时应观察到 |
| --- | --- | --- |
| P0 数据 | 固定 Polymarket 只读接口、核对分页与地址 | 只让受影响的指标缺失，保留原因，禁止缺失变零 |
| P0 发现 | 独立双榜、详情和公开地址溯源 | 官方公开比较样本与本站登记策略分开，无法计算的收益率不参与对应榜单 |
| P0 转化 | 登记、关注、跟投意向与归档 | 伪造身份不可获得认证标记，重复请求不放大金额，撤回后可复核 |
| P1 公开测试 | 主体认证、反冒用、限流、隐私与服务可靠性 | 身份不清不授予认领权，未验收不得对外运行 |
| 另行评审 | 实际跟投、独立 Vault、权益、费用和授权 | 没有可核验的资产和事件流水，禁止入金、代客交易或计提真实分成 |

## 复核证据

在 `52be40c` 的本地归档中执行。默认 Docker 安装 npm 依赖时证书链不受信任，在临时副本中仅给构建下载步骤挂载云环境的 CA，保留 TLS 检查。未把本机证书或该改动带进仓库。容器测试无外网。

| 检查 | 本次结果与边界 |
| --- | --- |
| Compose `check` | 类型、lint、三组合约一致性检查通过。Node 测试报告 334 项通过，0 失败、0 跳过，Python 21 项通过。包括模拟身份、Agent、合约和本地 Anvil 流程 |
| 本地隔离 Worker | `build:worker`、`test:worker` 6 项、`test:worker-guard` 1 项、`test:d1` 3 项、`test:v3:worker` 1 项通过。独立来源为 `https://oddsflock.invalid`，D1 使用 Miniflare |
| Compose `qa` | 基线回归通过。5 组浏览器配置下 40 套本地钱包模拟共 360 项，开发服务器 12 项，均无失败或跳过。未连接真实钱包 |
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
