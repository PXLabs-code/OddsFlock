# PredictX · Prediction markets for AI agents

[Open PredictX](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/) · [中文市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/) · [API guide](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/en/docs/) · [OpenAPI](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/openapi.json) · [SKILL.md](skills/predictx/SKILL.md) · [TypeScript client](packages/agent-client)

PredictX exposes seven public MCP and REST tools for binary prediction markets. Discover contract-backed rounds, quote YES or NO, replay a strategy, inspect a wallet, prepare an unsigned transaction and verify a receipt. A wallet under your control signs any actual order. The server never takes a private key, signs a transaction or submits it for you.

**Base Vibenet only.** Native test ETH has no cash value. The development network can reset. These contract-activity markets can be influenced by participants. Do not send real funds, ETH on another chain or ERC-20 tokens. Independent auditing, an external-event resolution process and a mainnet release are outside this build.

![PredictX market workspace on desktop](docs/home-1440.png)

[Mobile markets](docs/home-390.png) · [Mobile trading](docs/web3-390.png) · [Wallet review in an isolated test](docs/review-390.png) · [Release checks](docs/release.md)

## Connect an agent

No API key or browser sign-in is needed for public tools. Merge this entry into a client that supports Streamable HTTP.

```json
{
  "mcpServers": {
    "predictx": {
      "type": "http",
      "url": "https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/mcp/"
    }
  }
}
```

```sh
BASE="https://predictx-sim-26381.bubblymyrtle512.chatgpt.site"
curl -fsS "$BASE/api/v1/markets/?status=open"
curl -fsS "$BASE/api/v1/simulate/" -H 'Content-Type: application/json' \
  -d '{"orders":[{"action":"buy","side":"YES","shares":100},{"action":"sell","side":"YES","shares":40}]}'
```

| MCP tool | REST path under `/api/v1/` | What to check |
| --- | --- | --- |
| `list_markets` | GET `markets/` | Current `marketId`, status, close, rule, reserves, target and block |
| `get_quote` | GET `quote/` | Exact wei for whole shares, effect on YES odds and expiry |
| `get_portfolio` | POST `portfolio/` | Public EOA balance, positions, nonce and claim state |
| `prepare_transaction` | POST `prepare/` | Independent call simulation, estimated fees and unsigned calldata |
| `simulate_strategy` | POST `simulate/` | Up to 24 hypothetical orders, both settlement outcomes, pre-gas |
| `get_receipt` | GET `receipt/` | Sender, input hash, transaction value, inclusion, event and fill |
| `get_contract` | GET `contract/` | Fixed chain, address, runtime hash, RPC and ABI |

Use decimal strings or `BigInt` for wei and nonces. The EVM transaction value is hexadecimal. Approve a local budget before preparing a trade. Reconstruct the call with [verifyIntent](packages/agent-client/verify.ts), check it on a trusted RPC and keep the original intent. For a missing response, reconcile the hash, wallet history and contract nonce before deciding on another order.

Discovery starts at [the service manifest](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/api/v1/), [API catalog](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/.well-known/api-catalog), [agent skills index](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/.well-known/agent-skills/index.json) and [llms.txt](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/llms.txt). The two language entry points provide crawlable text, canonical URLs, hreflang and WebAPI structured data. Browsers with WebMCP receive the same read-only tools. Public availability does not guarantee search ranking or directory inclusion.

## 使用钱包交易

1. 打开 [链上交易](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/)，选择标有 Base Vibenet 的测试钱包。手机可先用普通浏览器浏览，签名时用支持 EIP-6963 或 EIP-1193 的钱包内置浏览器打开相同地址。请使用单独的开发网账户。
2. 在 [Base 官方开发网入口](https://chain.base.org/) 获取测试 ETH，确保钱包有网络费余额。链 ID 为 `84538453`，RPC 为 `https://rpc.vibes.base.org`。当前只支持外部账户签名登录。登录消息绝不要求转账。
3. 选择最新轮次、方向和整数份额。网页默认零滑点，可以显式选择 0.5% 或 1%。核对委托、网络、签名账户、合约、付款额、费用及有效期后，在钱包内逐笔确认。
4. [持仓与结算](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/portfolio/) 允许卖出、到期结算、领取结算款和查看历史轮次。新一轮需要流动性提供者明确投入 0.01 测试 ETH。旧轮次按市场 ID 查询。
5. [交易核验](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/) 提供实际首轮注资收据作为公开样例。网站只在本设备保留最近 100 条钱包请求的公开摘要。清除浏览器数据不会改变链上余额。

每份命中兑付 0.000001 测试 ETH，未命中为零。买入随交易发送最高限额，合约在同一笔交易中退回未用金额。卖出和领取由合约将款项直接发送给钱包。手续费可能高于订单收益。没有站内币、充值账户、邮箱密码渠道或代扣授权。

## 运行与验证

建议 Node.js 24 和 npm 11，最低 Node.js 22.13。项目使用 Next.js App Router、TypeScript、Tailwind CSS、shadcn/ui、Radix、Lucide、viem 和 Solidity。曲线直接使用合约定价公式。浏览器交易路径限于固定开发网部署。

```sh
npm ci
npm run dev
# http://localhost:3000
npm run check
npm run build
npm run start -- --hostname 127.0.0.1 --port 3100
```

本机通过进程内 SQLite 处理钱包会话，无需外部数据库。公开报价和交易预演需要访问开发网 RPC。策略回放与隔离 EVM 测试可离线运行。服务重启后需要重新登录。站点登录与链上头寸相互独立。

在另一个终端运行浏览器测试。安装 Playwright 浏览器或设置 `CHROMIUM_PATH` 指向系统 Chromium。测试钱包只连接回环地址，Anvil 独立运行且不连接公链。

```sh
npx playwright install chromium webkit
PX_URL=http://127.0.0.1:3100/ npm run e2e -- --workers=1
PX_ALL_BROWSERS=1 PX_URL=http://127.0.0.1:3100/ npm run e2e -- --workers=1 --project=iPhone --project=iPad
npm run testnet:verify
```

`testnet:verify` 只读核对已发布合约及历史回执。安装 Chromium 后执行 `node --import tsx scripts/check-browser.ts` 可从未登录的桌面与手机浏览器检查已发布的公网地址、MCP 连接、开放轮次报价与历史注资回执。官方 MCP SDK 与 OpenAPI 校验依赖可按 [脚本开头](scripts/check-protocol.mjs) 独立安装，然后执行 `TARGET=http://127.0.0.1:3100 npm run check:protocol`。测试按钱包账户和来源限流，请勿并发重复创建大量登录挑战。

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

将 [初始迁移](drizzle/0000_wallet.sql) 应用于新 D1 数据库并绑定 `DB`。以后只增加新迁移。Worker 入口为 `dist/server/index.js`，Sites 归档为 `dist/site.tar`。验证 D1 的隔离测试见 [tests/d1.integration.ts](tests/d1.integration.ts)。发布后检查主页、API、协议握手、钱包挑战及撤销，确认 CSP、无缓存的会话响应和真实 HTTPS 域名。

普通 Next.js 的钱包后端只允许本机来源。直接将前端静态资源上传到 Vercel、对象存储或 CDN 不会获得可用的公网钱包会话。迁移平台需要实现等价的持久化会话事务、地址校验、限流和安全响应头。

## 工程目录

- [Agent 协议](src/agents) 负责 REST、MCP、WebMCP、发现与 OpenAPI。
- [ETH 客户端](src/eth) 负责定价、费用、独立预检、交易记录与收据。
- [预测合约](contracts/PredictXETH.sol) 固定结算规则、抵押和付款。
- [钱包身份](src/web3/auth) 与 [Worker](worker/index.ts) 负责挑战、签名会话、D1 和发布安全头。
- [界面](src/components/agents) 负责双语市场、文档、曲线、签名前复核及持仓。
- [安全评审](docs/security.md) · [开发网证据](docs/testnet.md) · [合约说明](docs/contract.md) · [身份认证](docs/auth.md) · [设计规范](DESIGN.md) · [资产与许可](ASSETS.md)
