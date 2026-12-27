# 匿名开发者接入验收

这是一套由项目方运行的可重复检查。Node、Python 与 MCP 三条路径各自从站点首页域名下的 `/llms.txt` 开始计时，目标是在 **300,000 毫秒内**取得经本地校验的首个非原始系列报价。程序以既有的公开测试地址模拟操作，统计口径为内部检查。结果无法代表外部用户数量、人工接入时间、独立模型决策、交易量、上线率或投资表现。

## 运行

维护者使用受审版本的工作目录、Node 22 及以上、已安装的仓库开发依赖、Python 3.10 及以上。整个流程无需账号、令牌、钱包、签名或 GitHub 访问权限。站点只需向匿名请求提供公开内容。维护者本地保留已受信任的源码与构建工具，用来独立核对发布文件。普通用户可以直接从站点取得客户端，详见 [Python 试读](v31-python.md)。

```sh
# 从仓库根目录检查本地固定清单和离线场景
node --import tsx packages/python/update-pins.ts --check
python3 -B -m unittest discover -s packages/python -v
node --import tsx tests/v31-onboarding/acceptance.test.mjs

# 公网部署后分别计时，输出一份 JSON
node scripts/v31-onboarding/run.mjs

# 只排查一条路径
node scripts/v31-onboarding/run.mjs python
node scripts/v31-onboarding/run.mjs node
node scripts/v31-onboarding/run.mjs mcp
```

命令只接受三种路径名，拒绝自行指定 URL 或导入地址。公网固定为 `https://predictx-sim-26381.bubblymyrtle512.chatgpt.site`。全量验收应运行不带参数的命令。单路径成功只能说明对应路径可用。任一所选路径失败均返回非零退出码。程序不自动重试，不会因服务端返回其他链接而更换目标。

## 发现与验证

1. 每条路径独立取回 `llms.txt`、`SKILL.md`、同内容的 `skill.md` 和技能索引。核对已知同源链接、索引内的 SHA-256 和关键方法名。
2. 比对 OpenAPI 3.1、`/.well-known/mcp.json`、MCP `server/discover` 与 `tools/list`。预期 20 个方法，包含原始 7 个 ETH 工具、8 个测试 pxUSDC 工具和 5 个系列及目录工具。工具名称、固定 URL、请求方式、匿名访问与输入输出结构必须一致。
3. 从固定连接下载 `v3.mjs`、`v2.mjs`、`delegate.mjs`、`oddsflock.py` 和四个校验文件，逐字节比对本地受审构建。相同来源同时提供文件和摘要无法证明发布真实性，因此服务端字节都不执行。Node 和 MCP 导入本地构建的 V3 模块，Python 使用独立进程核对并导入本地源文件。其他两个模块仅核对构建。
4. 比对本地固定部署表，优先选 `daily`，若到期则选截止时间仍在 180 秒以上的其他非原始系列。用 1 份 YES 的买入报价检查市场条件、池储备、整数取整、链标识、区块时效和截止时间。若没有适用的非原始系列，验收直接失败。
5. 在同一系列核对状态和持仓，再读取公开榜及独立列出的内部策略 `s01`。公开榜无样本可以通过，后端不可用则失败。策略的样本量和 Brier 分数仅描述[隔离链回放](v31-run.md)。
6. 测试网工厂发布地址 `0x25156Cd1237837fF555620Fa3d388D9127F4C340` 用于新系列的 `faucet()` 草稿。检查领取前提、零附带金额、目标、选择器、10000 测试 pxUSDC 模拟返回值及 gas 预算。Python 走固定的 REST 模拟接口。
7. 用原始 V3 测试地址 `0xc5874e8630d11Bc5B12029eEE72325248ca399f0` 在原始系列另外选一个开放市场，为 1 份 YES 核对精确限价、余额、nonce、模拟值、截止时间和生成的 calldata。Python 客户端重建交易后由测试程序额外用本地 viem 复算 Keccak-256。两个地址分别见 [工厂发布记录](evidence/v31-publication.json) 和 [原始部署记录](v3-deployment.json)。

三条路径各自完成全流程。Node 使用本地 JavaScript SDK 的 REST 客户端，Python 使用标准库客户端和直连 HTTPS，MCP 将本地固定操作映射到实际的 `tools/call`，再用同版 JavaScript SDK 校验结构化结果。模拟调用均为只读的 `prepare`，没有签名、钱包权限或发送交易。结果中的 `inputHash` 代表调用数据摘要，不能作为交易哈希或收录证明。程序没有独立 RPC 核验，所有记录保留 `rpcVerified=false`。

## 读报告

| 字段                         | 含义                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `scope` 与 `environment`     | `internal` 表示项目方检查。`offline` 仅限本机测试，`public-testnet` 表示请求了正式测试站               |
| `startedAt`、`discoveryMs`   | 每条路径的 UTC 起点及发现阶段的累计时间，使用单调计时器测量耗时                                        |
| `verifiedMs`、`sdkSHA256`    | 完成四个客户端核对时的累计耗时及本地构建摘要                                                           |
| `firstQuoteMs`、`firstQuote` | 从发现请求到首个有效报价的毫秒数及其系列、市场、基点、微单位金额、区块和截止时间。缺失表示尚未成功报价 |
| `review`                     | 新系列的状态与可用测试余额、公开榜钱包数、内部策略得分及两次独立的未签名模拟                           |
| `elapsedMs`、`step`、`error` | 本路径总时长、最后到达的步骤及失败时的简短错误码                                                       |
| `ok`                         | 所选路径均完成且每条首报耗时都严格小于五分钟                                                           |

本地可信构建发生在计时开始前。计时包括实际网络发现、下载及比对四套客户端、导入、市场查询和首报价验证，Python 路径还包括子进程启动。三条路径顺序运行，可复用操作系统及 HTTP 连接缓存。离线用例固定时钟、隔离网络，用内存 HTTP 处理函数和可审计的报价夹具验证成功分支、链接与清单缺失、下载不符、价格偏差、gas 不足、目标被替换、输入摘要不符和五分钟超时。离线用时不得作为公网速度对外展示。

遇到 `SDK_MISMATCH` 或 `DIRECTORY_CHANGED` 时应先核对发布版本。不要导入远端文件、接受陌生合约或跳过校验。遇到 `FAUCET_PRECONDITION`、`V3_BALANCE` 或 `NO_OPEN_SERIES` 时应先检查测试网状态和样本是否过期。命令不会自动补资金或创建市场。
