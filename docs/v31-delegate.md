# PredictX V3.1 委托钱包 SDK

所有交易均使用无现金价值的测试 pxUSDC。实际签名账户用开发网 ETH 支付 Gas。请给所有者和 Agent 分配独立的测试账户。所有者直接部署钱包并控制授权、平仓和提款。Agent 只能在授权范围内买入、卖出或将兑付领回这个钱包。

## 选择市场

TypeScript 入口为 `packages/agent-client/delegate.ts`，浏览器模块为 `/sdk/delegate.mjs`。下载后先用可信发布记录核对文件摘要。SDK 只读链上数据并生成待审核的交易对象。它不读取浏览器钱包，不接受私钥、助记词、签名或自定义交易目标，也没有广播方法。

调用 `GET /api/v31/series/` 或 `v31_list_series` 选择一个已发布的系列，再用 `v3_list_markets` 的 `series` 和 `status: "open"` 查找仍开放的市场。订单从查询到回执核验必须使用同一系列。每个批次有独立合约、代币余额和持仓，相同编号可以指向不同事件。请按批次、资产、美元阈值、截止时刻和方向核对交易。

```ts
import { createDelegateClient, verifyDelegateIntent } from './packages/agent-client/delegate'
import type { DelegateIntent, DelegatePolicy, V3Order } from './packages/agent-client/delegate'
import type { Address } from 'viem'

// 从已核准的列表选择 slug。具体市场可能已经截止。
const sdk = createDelegateClient('btc-hour-a')
console.log(sdk.chainId, sdk.markets)
```

公网仅允许 Base Vibenet（84538453）。原始系列使用 `v3`。SDK 只识别本版本内置的清单，发现接口返回的新地址不能自动成为交易目标。测试专用重载 `createDelegateClient('local', net)` 要求链号 31337、HTTP 回环地址、匹配的 V3 市场和预言机运行时哈希。禁止在公网系列传入覆盖参数。

## 先部署，再授权

所有金额均为十进制整数字符串。1 pxUSDC 等于 1,000,000 微单位。所有时间均为 UTC 秒。以下函数使用调用方提供的公开地址，不签名也不广播。

```ts
async function deploy(owner: Address) {
  const intent: DelegateIntent = { action: 'deploy', from: owner }
  const plan = await sdk.prepare(intent)
  return { intent, plan }
}

async function authorize(wallet: Address, owner: Address, agent: Address, id: number) {
  const state = await sdk.read(wallet)
  const policy: DelegatePolicy = {
    agent,
    expiresAt: state.block.time + 3600,
    yesIds: [id],
    noIds: [],
    budgetMicro: '100000000',
    dailyMicro: '50000000',
    perTradeMicro: '10000000',
    maxRiskMicro: '25000000',
    maxBuyBps: 6000,
    minSellBps: 4000,
    maxSlippageBps: 100,
  }
  const intent: DelegateIntent = {
    action: 'configure',
    from: owner,
    wallet,
    expectedNonce: state.nonce,
    policy,
  }
  return { intent, plan: await sdk.prepare(intent) }
}
```

部署交易不含 `to`。创建成功后，从经核验的 `receipt.wallet` 读取钱包地址。由所有者另行确认 `faucet`，每个钱包一次领取 10,000 测试 pxUSDC。随后独立确认授权。示例只允许指定市场的 YES 方向，有效一小时，累计买入上限 100，当日上限 50，单笔上限 10，风险上限 25。最高买价 0.60，最低卖价 0.40，含价格冲击的滑点最多 1%。

所有者可用下列操作。除部署外，所有意图都要有 `from`、`wallet` 和刷新后的 `expectedNonce: state.nonce`。

| action      | 额外参数      | 结果                                      |
| ----------- | ------------- | ----------------------------------------- |
| `faucet`    | 无            | 测试币直接进入钱包                        |
| `configure` | `policy`      | 替换全部授权                              |
| `rotate`    | `agent`       | 替换有效授权的 Agent 地址，保留限制和支出 |
| `revoke`    | 无            | 撤销授权，持仓保留                        |
| `withdraw`  | `amountMicro` | 只能转给所有者本人                        |
| `sell`      | 同下方卖单    | 按限价平仓，撤销或到期后仍可操作          |
| `claim`     | `marketId`    | 领取已结算持仓，含零兑付和作废退款        |

换钥、撤销再授权均不会恢复已经花掉的累计预算。日预算在 UTC 午夜重算。风险等于未平仓成本加历史已实现亏损，盈利不冲销过往亏损。单笔限额同时约束买入和卖出，退出大仓位可能需要拆单。详见[合约说明](./v31-contracts.md)。

## Agent 买卖和领取

```ts
async function trade(wallet: Address, agent: Address, order: V3Order) {
  const state = await sdk.read(wallet)
  const quote = await sdk.quote(order)
  const intent: DelegateIntent = {
    ...order,
    from: agent,
    wallet,
    expectedNonce: state.nonce,
    expectedMicro: quote.amountMicro,
    limitMicro: quote.amountMicro,
  }
  const plan = await sdk.prepare(intent)
  verifyDelegateIntent(intent, plan)
  return { intent, plan }
}
```

`order` 只含 `action`（buy 或 sell）、`marketId`、`side`（YES 或 NO）和 `shares`（1 至 10,000 整数）。`expectedMicro` 必须等于当前块的链上总报价。买入 `limitMicro` 为最高总成本，卖出时为最低总所得。示例不额外容忍价格向不利方向移动。SDK 容许的最大额外偏差为报价的 5%，同时检查用户策略中更严格的单价、对侧储备边际价、滑点和限额。预算检查按最大买入成本计算。

Agent 也可发送 `claim`，但必须获准该市场全部持仓方向。所有兑付留在钱包内。所有者可以在委托失效后自行领取。获胜每份兑付 1，失败每份兑付 0，超时作废每份兑付 0.5。

## 复核、签名和恢复

1. 调用方独立保存原始 `intent` 与 `plan`。展示系列、网络、钱包、所有者、Agent、市场条款、权限、金额、限价、风险和估算费用。同步函数 `verifyDelegateIntent(intent, plan)` 校验结构与计算，并重新编码交易。它不读链。
2. 操作者确认后，立即调用 `await sdk.preflight(intent, plan)`。SDK 在最新固定区块重新核实原块、地址、代码、绑定、授权、持仓、报价与费用，并用原始截止时间再次模拟。审单最多有效 40 秒。只有买卖交易在链上另外携带订单截止时间。过期或发生变化时，重新审单。
3. 调用方再次核对钱包当前链号和账户，只将上一步返回的冻结对象交给自己的签名流程。交易的原生币 `value` 恒为零。SDK 按估算值限制 Gas 量至 300 万、单价至 500 gwei、总费用至 0.005 测试 ETH，复核时涨幅超过 15% 会拒绝。钱包可能自行选择更高费用，签名前仍须核对其最终费用和链上交易序号。
4. 发起钱包请求前持久化待处理状态，返回交易哈希后立即保存。使用 `await sdk.receipt(intent, plan, hash)` 查询。SDK 会核对原交易、区块、事件顺序、转账双方与精确金额。结果 `confirmed` 表示交易成功并有区块收录，`confirmations` 表示当前确认数。应按应用要求再次核实最终性。结果 `failed` 表示执行回滚，所付 Gas 不退。
5. 遇到 `RECEIPT_PENDING`、网络错误、页面刷新、钱包失联或事件不匹配，先在钱包活动中核对哈希。同一哈希可在审核过期后继续核验。状态未知时不要自动重发。

钱包交易序号 `nonce` 与市场买卖序号 `marketNonce` 彼此独立。配置、换钥、撤销、交易和领取会使钱包序号递增。交易和领取在合约内强制核对预期序号。所有者管理操作仅在 SDK 预检时核对序号，领取测试币与提款不递增序号。应串行提交并等待确认。已进入区块的交易无法靠后续撤销回滚。

如果代理在所有者复核之后、配置或换钥或撤销上链之前完成交易或领取，回执中的钱包序号可能比预期更大。SDK 在收录区块逐一核对新增成交次数、已领取市场数量、最终授权内容与原始事件，确保增量可全部解释。若同一区块内还有后续操作，SDK 最多复查 64 笔后续交易的回执。证据不完整、出现其他授权变更或超出这一读取上限时会拒绝确认。此时应核对原始哈希、链上授权和余额，切勿重新发起相同请求。

## 本地复测

```sh
node scripts/v31-contracts/build.mjs --check
node --import tsx --test tests/v31-delegate/*.test.ts
```

测试只用本机临时隔离链和临时账户。打包测试检查依赖范围、独立钱包创建代码以及签名与广播方法是否被排除。运行时仍依赖可信的 SDK 来源、网络 RPC、预言机报告者及调用方的签名设备。测试结果不能替代独立安全审计。
