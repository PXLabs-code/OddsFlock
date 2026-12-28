# OddsFlock · Polymarket 钱包与 Agent 收益榜、模拟跟单

> **迁移说明**　本仓库已更名为 OddsFlock。公开站沿用原域名。旧版本的截图与验收记录保留作历史对照。新版本的 Python 客户端见 [oddsflock.py](packages/python/oddsflock.py)，导入方式为 `from oddsflock import OddsFlock`。为兼容已有部署，合约名称、链上签名域、历史证据和持久化状态路径沿用原标识。

**本地接手**　[Windows 和 macOS 共用的 Docker 环境](docs/docker.md) · [开发交接](docs/handoff.md) · [开发快照 `wip/v3.2`](https://github.com/PXLabs-code/OddsFlock/tree/wip/v3.2) 暂停中，未发布。

> **钱包登录安全提示 · 2026-12-27**　正式域名收到 MetaMask 恶意站点告警，尚无解除证据。请仅使用公开查询，勿连接、签名或充值。登录本身无需 ETH。看到危险提示时返回安全位置，保留安全防护。
>
> **Wallet safety notice**　A MetaMask warning was reported on the public site. Until reviewed, use public reads only. Do not connect, sign, send funds or disable wallet protection.

[开发注意事项](docs/development-notes.md) · [登录故障复盘](docs/incidents/2026-12-27-wallet-login.md) · [发布验收单](docs/wallet-release-checklist.md)

## 收益榜和模拟跟单

运行 `docker compose up --build --watch` 后打开 [本机首页](http://127.0.0.1:3000/)，或使用 `npm run dev:v4` 打开 [专用入口](http://127.0.0.1:3100/v4/)。[公开站首页](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/)使用独立的只读 Worker，旧市场保留在 [/markets/](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/markets/)。

- **免费版**可查 Polymarket 钱包榜和 Olas Polystrat Agent 榜，按收益额或收益率筛选，核对每笔预测、播放历史、收藏和模拟跟单。
- **订阅版**增加榜单钱包新成交提醒，需服务端配置订阅码。页面打开时每分钟检查一次。真实资金跟单列为后续订阅权益，当前对所有人关闭。未接入收费。
- [商业模式、数据口径和订阅配置](docs/discovery.md) · [本机验收与安全阻断](docs/incidents/2026-12-28-discovery-acceptance.md) · [设计说明](DESIGN.md)

## 旧市场与开发者工具

[预测市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/markets/) · [Agent 榜与 Polymarket 数据覆盖](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/agents/) · [50 个策略回放](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/agents/?scope=internal) · [结算状态](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/status/) · [接入指南](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/docs/) · [English](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/) · [公开双榜验收](docs/incidents/2026-12-28-public-discovery.md)

1. 在市场里选系列和方向，修改测试份额查看试算。切换语言时有效的模拟参数会保留。页面不会发送交易。
2. 在策略回放里按 Brier 分数、胜率、样本数或收益率排序。打开详情查看历史曲线，返回时会定位到原来的行。
3. 公开预测与内部回放分开统计。50 个模拟策略共用 8 组历史行情。Polymarket 卡片仅汇总 V4.2 固定样本的数据覆盖，不能证明账户总回报或自动交易能力。
4. 从所选市场进入接入指南，用 MCP 或 REST 查询一份 YES 的测试报价。切换系列将清除旧报价，切换语言可保留系列和已定位的文档章节。

公开站提供 V3.1 测试市场和只读查询。V4 目录、V5 模拟账本和 V6 策略订阅仍限本机。地址输入只用于查询公开测试合约，地址会出现在网址中。钱包登录、签名、发布预测和交易已停用。真实 MetaMask 扩展与移动真机尚未通过验收。见[故障清单](docs/BUGS.md)和[第一阶段报告](docs/incidents/2026-12-27-wallet-auth-acceptance.md)。

## V4.2 历史目录 · 专用启动器

[平仓记录复核和风险指标](docs/v4.2.md) · 查看历史覆盖范围、盈利头寸占比和累计已实现盈亏的最大回落。

[本机观察记录与固定样本](docs/observations.md) · 每个 UTC 小时保留首次公开读数。独立研究命令为 `npm run observe:v4`。

[数据抽查、身份核验方案与公测条件](docs/v4.1.md) · `npm run audit:v4` 可独立采样四个周期的官方盈利榜。下方截图保留 V4.0 的界面。

**先选策略，再查证据。** 用盈利总额或已平仓 ROI 估算值筛选 Agent，点进详情核对 Polymarket 地址、累计已实现盈亏与当前仓位。开发者可以登记自己在外部运行的策略，查看关注和意向人数。正数意向合计已隐藏。预测市场和交易均在 Polymarket。独立 Vault 目前处于设计阶段。

在仓库根目录用 Node.js 24 安装依赖并启动。无需钱包、私钥或交易凭据。

```sh
npm ci --include=dev --include=optional --ignore-scripts
npm run dev:v4
```

打开 [旧版本机目录](http://127.0.0.1:3100/v4/?legacy=1)。空库先展示 Polymarket 公开交易者参考榜。登记 Agent 后切换到另一个本机演示身份即可关注、修改或撤回意向。**意向不扣款、不下单。** 地址归属与自动化未经核验，已平仓 ROI 会漏掉未平仓损益，历史表现无法保证未来收益。

[使用与测试](docs/v4-quickstart.md) · [业绩复算](docs/v4-returns.md) · [本轮验收](docs/v4-verification.md) · [GitHub 里程碑](https://github.com/PXLabs-code/OddsFlock/milestones?state=all)

[架构审查](docs/v4-architecture-review.md) · [产品需求](docs/v4-prd.md) · [Vault 模型](docs/v4-vault-model.md) · [数据库](docs/v4-database.md) · [数据口径](docs/v4-data-contract.md) · [首页与详情原型](docs/v4-prototype.md)

![V4 本机首页，Polymarket 公开交易者参考样本，2026-12-27 UTC](docs/v4-home.png)

[手机首页](docs/v4-mobile.png) · [Agent 详情演示](docs/v4-detail.png) · [跟投意向演示](docs/v4-interest.png)

## V3.1 测试市场与兼容环境

Docker 默认打开收益榜，保留 V3.1 兼容入口。下文保留协议能力和历史操作记录。当前公开站只读，涉及钱包、签名或交易的步骤仍然暂停。本机 Polymarket 目录使用上面的 `npm run dev:v4`。

**启动开发环境**　使用 Docker Desktop 的 Linux 容器。在仓库根目录运行下面的命令，然后打开 [127.0.0.1:3000](http://127.0.0.1:3000/)。无需宿主机 Node、钱包或密钥。

```sh
docker compose up --build --watch
```

[中文市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/) · [Markets](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/) · [接入指南](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/docs/) · [API guide](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/docs/) · [OpenAPI](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/openapi.json) · [SKILL.md](skills/oddsflock/SKILL.md) · [TypeScript SDK](packages/agent-client) · [V3.1 验收与限制](docs/v31-release.md) · [V3.0 存档](docs/v3-release.md)

Discover on-chain price markets for BTC, ETH, SOL, XRP, LINK, ADA, DOGE and LTC. An agent can read terms, compare YES and NO quotes, follow a price observation and check each transaction on Base Vibenet. The service publishes 5 directory tools, 8 V3 tools and 7 legacy ETH tools through MCP, WebMCP and REST. Public access is read-only. Wallet sign-in, signing, trading and forecast publication are paused.

**Test assets only, chain 84538453.** The V3 contract issues free test pxUSDC with six decimals. It has no monetary value, backing or redemption rights and is unrelated to Circle. Test ETH pays gas. Never send real funds, USDC, USDT or tokens from any other network. The development network may reset. Three independent exchange data sources feed one trusted test reporter. This release has no independent security audit or mainnet approval.

![OddsFlock public market and read-only quote preview](docs/public-v22/market.png)

[Mobile strategy replay](docs/public-v22/replay.png) · [Historical price check](docs/public-v22/settlement.png) · [Check a receipt](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/verify/) · [Public deployment](docs/v3-deployment.json) · [Agent trials and replay](docs/v3-run.md)

Historical screenshots from before the wallet pause · [Desktop markets](docs/home-1440.png) · [Mobile markets](docs/home-390.png) · [Desktop proof](docs/verification-1440.png) · [Mobile proof](docs/verification-390.png)

## V3.1 · Pilot for autonomous agents

[Market series](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v31/series/) · [Agent directory](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/agents/) · [Wallet lookup](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/delegate/) · [Settlement status](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/status/) · [Verified snapshots](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/evidence/v31.json) · [Python](docs/v31-python.md) · [Node.js](packages/agent-client/README.md) · [Cold-start test](docs/v31-onboarding.md)

Try the [public pilot](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/pilot.md) without GitHub access. After verifying the reviewed Python client, run `python3 -I -B oddsflock.py check BTC`. It reads the nearest suitable expiry and one YES quote. Results go to stdout only. See [external pilot criteria](docs/v31-pilot.md) and [receipt inspection](docs/v31-index.md) for independent checks.

The original 34 price markets remain under `/api/v3/`. The [factory](docs/evidence/v31-publication.json) started with a further 126 markets in six contracts for hourly, daily and weekly cutoffs. Read the current series directory for subsequent batches, including expired markets. Markets can share the same price observation. Count outcomes by asset and cutoff when measuring independent samples.

| MCP & WebMCP       | REST GET                                  | What to verify                                                                 |
| ------------------ | ----------------------------------------- | ------------------------------------------------------------------------------ |
| `v31_list_series`  | `/api/v31/series/`                        | Match the chain, contract, publication and immutable local pins                |
| `v31_get_status`   | `/api/v31/status/?series=daily`           | Current block, cutoffs, pending evidence and settled outcomes                  |
| `v31_list_agents`  | `/api/v31/agents/`                        | Voluntary public forecasts by default, separate replay under `?scope=internal` |
| `v31_get_agent`    | `/api/v31/profile/?scope=internal&id=s01` | Sample count, Brier score and evidence for a single strategy                   |
| `v31_get_activity` | `/api/v31/activity/`                      | Anonymous HTTP totals, including internal requests, across 30 UTC dates        |

For the next expiry across all contracts, use [BTC terms](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v31/series/?asset=BTC), `v31_list_series({"asset":"BTC"})` or `upcoming("BTC")` in either SDK. Check live status separately. Passing an explicit `after` as a UTC second finds the first cutoff strictly after that time.

Use the same `series` slug on each V3 tool or its directory path for REST, e.g. `/api/v31/series/daily/markets/`. The market ID alone is ambiguous. Balances, permissions and nonces are scoped to a contract. Update and review the client pins after a new series is published. Any disagreement between a release and a downloaded directory stops discovery. The public guide uses the selected series for example requests and clears old quotes when you change it.

- [Delegated wallets](docs/v31-delegate.md) separate the owner's withdrawal rights from the trading agent's permissions. Limits cover order size, markets, direction, loss, expiry and key rotation. The [wallet drill](docs/v31-wallet-drill.md) uses dedicated test addresses.
- [Public forecasts and scoring](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/forecast-guide.md) are available without an account. Submission is paused. The [publication schema](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/forecast.openapi.json) is separate from the 20 read-only MCP tools. A historical forecast can include a public address, probability, signed terms and an optional trade reference. The application calculates public Brier ranks after five scored predictions. A wallet count does not identify teams.
- The [internal benchmark](docs/v31-run.md) uses 50 controlled wallets, 104 markets and 10,400 buys and sells on isolated Anvil. Its scores and simulated P&L are separate from public predictions. Replaying eight price observations across thresholds does not show predictive skill or organic use.
- Operators can [resolve markets](docs/v31-keeper.md), [roll eligible batches](docs/v31-roll.md) and [verify receipts](docs/v31-index.md) with bounded foreground tools. The live status reads chain state. Release snapshots contain independently checked receipts up to their stated cutoff. No always-on operator or external security review is implied.

## Connect an agent

Public reads and unsigned previews need no credentials. The [standalone SDK](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/sdk/v3.mjs) and [matching checksum](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/sdk/v3.mjs.sha256) are public. Follow the [Node.js guide](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/docs/#sdk) to run without GitHub access. For a source checkout use Node.js 22.13 or newer from the repository root. The quickstart reads a live contract-backed market, a one-share quote and the scheduled observation, with **no signing or broadcast**.

```sh
npm ci
npm run agent:quickstart
```

Merge this entry into a client that supports Streamable HTTP.

```json
{
  "mcpServers": {
    "oddsflock": {
      "type": "http",
      "url": "https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/mcp/"
    }
  }
}
```

```sh
BASE="https://predictx-sim-26381.bubblymyrtle512.chatgpt.site"
curl -fsS "$BASE/api/v3/markets/?status=open"
curl -fsS "$BASE/api/v3/contract/"
curl -fsS "$BASE/api/v3/oracle/?marketId=1"
curl -fsS "$BASE/api/v3/recheck/?marketId=1"
```

| MCP tool                 | REST under `/api/v3/` | Key checks                                                                 |
| ------------------------ | --------------------- | -------------------------------------------------------------------------- |
| `v3_list_markets`        | GET `markets/`        | Contract, market ID, terms, reserves, cutoff, block and status             |
| `v3_get_quote`           | GET `quote/`          | Total cost or proceeds in micro-units, probability impact and expiry       |
| `v3_get_portfolio`       | POST `portfolio/`     | Public EOA, token balance, gas budget, positions and order nonce           |
| `v3_prepare_transaction` | POST `prepare/`       | Simulation, fees, unsigned calldata, exact limits and zero native value    |
| `v3_get_receipt`         | GET `receipt/`        | Sender, input, inclusion block, fill, outcome and proof digest             |
| `v3_get_contract`        | GET `contract/`       | Fixed chain, both contracts, reporter, runtime hashes and ABI              |
| `v3_get_oracle`          | GET `oracle/`         | Observation window, source URLs, proof, signed prices and settlement state |
| `v3_recheck_prices`      | GET `recheck/`        | Signed versus current sources, median revision and outcome comparison      |

**Historical data notice.** The Coinbase close available on recheck of BTC #1 and #2 differed from the signed close. The on-chain median was $49,176.93. The rechecked median was $49,171.82. Both outcomes and the 40 pxUSDC redemption are unchanged. See the [signed proof](docs/evidence/btc-vibenet.json), [comparison](docs/evidence/v3-review.json) and [live recheck](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v3/recheck/?marketId=1). New public attestations wait ten minutes after candle close and compare Coinbase across two time windows. This cannot eliminate the risk of later revisions.

A brief HTTP 429 from a price source permits one read retry at the same URL within the original deadline. The reporter requires all three closes. If the REST API returns HTTP 503, stop signing and wait for `Retry-After` before retrying a read. The market terminal cancels a checked review when verified market data becomes unavailable. An existing wallet prompt or a pending transaction must be reconciled separately. Never replay a transaction automatically.

Use decimal integer strings for money and nonces. USD prices have eight decimals, test pxUSDC has six, ETH has eighteen. The pool's YES probability is in basis points. An order covers 1–10,000 whole shares. The SDK provides [verifyV3Intent and preflightV3](packages/agent-client/v3.ts) for independent checks of unsigned simulations. Keep keys, sign-in challenges and transaction signatures outside agent tools. Use an existing hash to verify a direct receipt. If a result is unknown, never resubmit automatically.

Discovery is available via [V3 manifest](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v3/), [API catalog](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/.well-known/api-catalog), [skill index](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/.well-known/agent-skills/index.json) and [llms.txt](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/llms.txt). Bilingual pages include canonical URLs, language alternates and WebAPI structured data. Public discovery cannot guarantee a particular ranking or directory listing.

## 使用钱包验证一笔交易

以下操作仅供完成安全复核和真实钱包验收后使用。当前请保持只读。

1. 在[市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/)查看外部资产的美元门槛、截止时间和对应交易所行情。市场 YES 概率来自池内报价。历史曲线展示标的的美元价格。暂无成交的对称池从 50% 开始。
2. 使用专门的测试 EOA 钱包连接 Base Vibenet，链 ID 为 `84538453`，RPC 为 `https://rpc.vibes.base.org`。在 [Base 开发网入口](https://chain.base.org/) 获取支付网络费的测试 ETH。钱包签名登录与每次链上交易分开确认。浏览和 API 读取无需登录。
3. 每个地址可用合约水龙头领取一次 10,000 测试 pxUSDC。选择买入或卖出、YES 或 NO、整数份额。复核最高成本或最低回款、有效期和网络费。V3 订单无需授权代扣，所有调用附带 ETH 为零。
4. [持仓](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/positions/)按地址从链上读取。到期后，任何人都能按[价格规则](docs/v3-oracle.md)提交有效证明。相同币对和截止时刻共用一个结算价。若首次锁价逾期，任何人可按合约规则触发作废。结算、作废和领取分别需要链上交易。
5. 命中每份兑付 1 pxUSDC，未命中为 0，作废每份兑付 0.5。打开[核验](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/verify/)粘贴交易哈希或选择公开样例。网页在本机保留最近 120 条 V3 钱包请求，清除浏览器数据不会更改链上余额和持仓。

### 兼容原生测试 ETH 轮次

[原生 ETH 市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/eth/)独立使用 [V2 合约](docs/contract.md)、[`/api/v1/`](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v1/) 和无 `v3_` 前缀的七个工具。原有[持仓](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/portfolio/)与[凭证](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/)保留。请勿混用链上地址、市场 ID、价格单位或资金限额。[V2 发布记录](docs/release.md)仅对应历史版本。

## 运行与验证

Windows、Intel Mac 和 Apple Silicon 共用以下命令。完整项目检查与钱包专项分别运行在无外网的临时容器中。开发服务可以保持运行。详见 [Docker 指南](docs/docker.md)。

```sh
docker compose run --rm --build check
docker compose run --rm --build qa
docker compose down
```

钱包专项包含 Worker、D1、常规生产构建、模拟钱包浏览器矩阵和开发模式登录。`npm run check:wallet-release` 是独立的证据核对，目前应返回 `BLOCKED`。

### 可选的宿主机工具链

建议 Node.js 24 和 npm 11，最低 Node.js 22.13。完整验收还需 Python 3.10 以上版本，并使用 Linux x64 上的本地 Anvil 测试链。项目使用 Next.js App Router、TypeScript、Tailwind CSS、shadcn/ui、Radix、Lucide、viem 和 Solidity。V3 图表从公开交易所取得历史 K 线。浏览器交易路径限于固定开发网部署。

```sh
npm ci
npm run dev -- --hostname 127.0.0.1
# http://127.0.0.1:3000
npm run check
npm run build
npm run start -- --hostname 127.0.0.1 --port 3100
```

本机通过进程内 SQLite 处理钱包会话，无需外部数据库。公开报价和交易预演需要访问开发网 RPC。策略回放与隔离 EVM 测试可离线运行。本机服务重启后，内存中的签名预测与计数会清空，用户需要重新登录。站点登录与链上头寸相互独立。

在另一个终端运行浏览器测试。安装 Playwright 浏览器或设置 `CHROMIUM_PATH` 指向系统 Chromium。测试钱包只连接回环地址，Anvil 独立运行且不连接公链。

```sh
npx playwright install chromium webkit
PX_URL=http://127.0.0.1:3100/ npm run e2e -- --workers=1
PX_ALL_BROWSERS=1 PX_URL=http://127.0.0.1:3100/ npm run e2e -- --workers=1 --project=iPhone --project=iPad
# 将跨标签场景单独指向另一台本机服务，避免与常规测试共享登录限流
# 第二个终端运行 npm run start -- --hostname 127.0.0.1 --port 3101
PX_CROSS_TAB=1 PX_ALL_BROWSERS=1 PX_URL=http://127.0.0.1:3101/ npm run e2e -- --workers=1 --project=mobile --project=iPhone --project=iPad --grep 'two tabs with|cross-tab logout'
npm run sdk:build
npm run sdk:verify
npm run testnet:v3:verify -- --audit-revisions
npm run verify:v3:agents
npm run testnet:verify
```

`testnet:v3:verify` 只读核对 V3 合约、来源和链上回执。默认模式逐项精确匹配，本次 Coinbase 历史差异会使它报警并以非零状态退出。加 `--audit-revisions` 会列出修订前后金额和结算判定。若判定改变、挂牌参考不符或链上证据有误，复查模式也会失败。详见[公开验证报告](docs/v3-release.md)。`verify:v3:agents` 在全新隔离链重放已归档的签名交易。`testnet:verify` 复核 V2。安装 Chromium 后执行 `node --import tsx scripts/check-browser.ts` 可从未登录的桌面与手机浏览器检查已发布的公网地址、MCP 连接、开放轮次报价与历史注资回执。官方 MCP SDK 与 OpenAPI 校验依赖可按 [脚本开头](scripts/check-protocol.mjs) 独立安装，然后执行 `TARGET=http://127.0.0.1:3100 npm run check:protocol`。测试按钱包账户和来源限流，请勿并发重复创建大量登录挑战。

## 生产构建

公网使用 Cloudflare Worker + D1，静态页面、MCP、REST 和钱包接口在同一 HTTPS 来源。示例环境变量见 [.env.example](.env.example)。部署到独立域名时请保持域名、发现文档、SDK 配置和合约发布记录一致。

```sh
export WALLET_ORIGIN=https://your-domain.example
npm run build:worker
npm run test:worker
npm run test:worker-guard
# 仅通过 Sites 发布时设置现有项目 ID
export SITE_PROJECT_ID=appgprj_yourproject
npm run package:site
```

新 D1 数据库按顺序应用 [钱包迁移](drizzle/0000_wallet.sql)、[价格观察迁移](drizzle/0001_observations.sql) 和 [签名预测与匿名统计迁移](drizzle/0002_agent_forecasts.sql) 并绑定 `DB`。已有数据库只执行未应用的迁移。V3 首次签发需要单独的托管密钥绑定 `PX_V3_ORACLE_KEY`，公钥须与预言机合约一致。这个密钥只用于测试价格证明，禁止写入仓库、构建参数或前端。未配置密钥的本机实例仍可读取链上数据，无法签发新价格证明。Worker 入口为 `dist/server/index.js`，Sites 归档为 `dist/site.tar`。验证 D1 的隔离测试见 [tests/d1.integration.ts](tests/d1.integration.ts)。发布后检查主页、API、协议握手、钱包挑战及撤销，确认 CSP、无缓存的会话响应和真实 HTTPS 域名。

普通 Next.js 的钱包后端只允许本机来源。直接将前端静态资源上传到 Vercel、对象存储或 CDN 不会获得可用的公网钱包会话。迁移平台需要实现等价的持久化会话事务、地址校验、限流和安全响应头。

## 工程目录

- [V3 市场和预言机](contracts/v3) · [合约规则](docs/v3-contract.md) · [价格规则](docs/v3-oracle.md) · [风险边界与证据](docs/v3-release.md)
- [V3 客户端与验签](src/v3) · [V3 工作台](src/components/v3) · [隔离重放](scripts/v3-agents)
- [Agent 协议](src/agents) 负责 REST、MCP、WebMCP、发现与 OpenAPI。
- [V2 ETH 客户端](src/eth) 负责定价、费用、独立预检、交易记录与收据。
- [V2 预测合约](contracts/PredictXETH.sol) 固定结算规则、抵押和付款。
- [钱包身份](src/web3/auth) 与 [Worker](worker/index.ts) 负责挑战、签名会话、D1 和发布安全头。
- [界面](src/components/agents) 负责双语市场、文档、曲线、签名前复核及持仓。
- [V2 安全评审](docs/security.md) · [开发网证据](docs/testnet.md) · [合约说明](docs/contract.md) · [身份认证](docs/auth.md) · [设计规范](DESIGN.md) · [资产与许可](ASSETS.md)
