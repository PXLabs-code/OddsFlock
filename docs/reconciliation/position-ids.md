# 事故窗口内三条记录的代币编号复核

2026-12-29 UTC。按[旧缓存摘录](evidence/public-cache-20261229.json)核对 [xtxpleasecallme 专项](xtx.md)的代币编号与市场条件，结果见[离线输出](evidence/position-ids-20261229.json)。本页仅说明已知字段在公开规则下是否相容，不签发链上成交或收益结论。

| 12 月 28 日 UTC | 缓存原文 | 按规则复算 | 适用范围 |
| --- | --- | --- | --- |
| 12:07:36 | 买入，No，来源金额 $14.000000 | 新制负风险模块，条件索引 1，结果索引 1，条件字段完全相符 | [堪萨斯城市长选举](https://polymarket.com/event/2027-kansas-city-mayoral-election)公开页存在 Crispin Rea 选项。只核到事件页 |
| 12:06:48 | 买入，Yes，来源金额 $0.672000 | 旧制负风险 CTF，WrappedCollateral，索引集合 1，代币匹配 | [Marco Rubio 2028 选举结果](https://polymarket.com/event/marco-rubio-2028-election-exact-outcome/will-marco-rubio-win-the-2028-presidential-election-path)的当选选项与记录对应 |
| 12:06:45 | 买入标识和条件，未取到名称、结果标签和来源金额 | 旧制负风险 CTF，WrappedCollateral，索引集合 2，代币匹配。在此约定下指向 No | 仅识别规则。原始标签和金额均保留为空 |

前两项公开页面于 05:21 UTC 核对。页面上的现价和概率没有进入历史核算。第三行取自被截断记录的 `id` 字段和 `condition`，没有从编号补写金额。两个完整记录在旧缓存预览和首屏中各出现一次，两个视图合计只记两行。

## 校验方法

1. 第一行按 [Ids.sol 固定格式](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/src/libraries/Ids.sol#L8-L20)解码，清除结果字节后与缓存条件一致。[NegRiskModule](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/src/modules/NegRiskModule.sol#L62-L70)的模块号为 2，实条件槽位数 128，索引 1 为第二个实条件。合成 Other 的索引是 128。该模块的[转换实现](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/src/modules/NegRiskModule.sol#L209-L229)使用 1 表示 No，0 表示 Yes。这不证明实际发生了转换或结算。
2. 第二、三行使用[旧适配器地址表](https://github.com/Polymarket/neg-risk-ctf-adapter/blob/f78b35b0863b4308a431ca307d06f49b2ea65e78/addresses.json#L13-L22)及[适配器函数](https://github.com/Polymarket/ctf-exchange-v2/blob/ccc0596074f4dfd62c944fbca4de252893b82b4b/src/adapters/libraries/CTFHelpers.sol#L14-L22)的二元根集合约定。使用已知条件分别核对 USDC.e 和 WrappedCollateral 两类标准输入，每类各查 Yes 与 No。每条恰有一种与代币完全吻合。旧制采用集合掩码 1、2，对应 Yes、No，与第一行的结果索引含义不同。
3. 采用已发布的 [Gnosis 标识工具](https://github.com/Polymarket/conditional-tokens-contracts/blob/a927b5a52cf9ace712bf1b5fe1d92bf76399e692/utils/id-helpers.js)。先用[官方子图的标准和负风险测试向量](https://github.com/Polymarket/polymarket-subgraph/blob/7a92ba026a9466c07381e0d245a323ba23ee8701/tests/getPositionId.test.ts#L5-L50)验证四个已知答案，再核对事故摘录。编号按十进制整数和 32 字节十六进制比较，避免浮点损失。
4. 仍缺历史合约、发行方、上游交易原文、区块与回执。旧制还需按[条件创建事件](https://github.com/Polymarket/polymarket-subgraph/blob/7a92ba026a9466c07381e0d245a323ba23ee8701/pnl-subgraph/src/ConditionalTokensMapping.ts#L143-L154)核实预言机和结果数。不能因编号相容就认定某交易所、结算路径或抵押品实际投入。新旧条件也不能直接合并为同一资产。

## 重放

在有项目依赖的可信工作区运行。常规重放只核对已保存的检查结果与原摘录的绑定，退出 2 表示事故证据尚不完整。

```sh
node --import tsx scripts/replay-public-cache.ts
```

若需独立重新推导旧制编号，使用单独的临时依赖目录。以下准备步骤仅下载软件包，不填写钱包地址、请求凭据或 RPC。固定 npm 包版本，禁止安装脚本，保留项目现有的依赖锁。测试会在加载工具前核对原文件的 SHA-256，统一换行后再与上述 Polymarket 版本逐字节对应。

```sh
set -eu
umask 077
mkdir -p .px-lab/position-check
(
  cd .px-lab/position-check
  npm install --prefix "$PWD" --save-exact --ignore-scripts --no-audit --no-fund web3-utils@1.10.4
  npm pack --ignore-scripts --silent @gnosis.pm/conditional-tokens-contracts@1.0.3
  tar -xOf gnosis.pm-conditional-tokens-contracts-1.0.3.tgz package/utils/id-helpers.js > public-id-helpers.cjs
)
node --import tsx tests/audit/incident-positions.mjs --isolated > .px-lab/position-check/actual.json
cmp .px-lab/position-check/actual.json docs/reconciliation/evidence/position-ids-20261229.json
```

结果文件 SHA-256 为 `7a0020e6ef1e3304c527cd9d3afaf6bf935f3574b3220c122293a89e0ce90312`。测试通过只表明编号复算一致，链上回执数量仍为 0，第三行的 `observedLabel` 和 `thirdReportedMicro` 均为 null。
