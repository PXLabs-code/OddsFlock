# Python 读取与订单草稿

Python 3.10 及以上，客户端只有 `oddsflock.py` 一个文件，仅使用标准库。固定连接 OddsFlock 的 Base Vibenet 测试服务，链 ID 为 `84538453`。每个系列拥有独立的测试 pxUSDC、市场编号、余额和订单 nonce。1 测试 pxUSDC 等于 1,000,000 微单位，没有兑换承诺。

## 获取与检查

站点更新前，请直接使用仓库中的 `packages/python/oddsflock.py`。以下下载命令仅适用于已发布新 SDK 的站点。

在空目录执行以下命令。下载过程不会导入远端文件。

```sh
origin=https://predictx-sim-26381.bubblymyrtle512.chatgpt.site
curl --fail --silent --show-error --proto '=https' "$origin/sdk/oddsflock.py" -o oddsflock.py
curl --fail --silent --show-error --proto '=https' "$origin/sdk/oddsflock.py.sha256" -o oddsflock.py.sha256
python3 -I - <<'PY'
from pathlib import Path
from hashlib import sha256

digest = sha256(Path("oddsflock.py").read_bytes()).hexdigest()
if Path("oddsflock.py.sha256").read_bytes() != (digest + "  oddsflock.py\n").encode("ascii"):
    raise SystemExit("Unexpected SHA-256")
print(digest)
PY
```

同源 SHA-256 只能发现传输损坏或版本不一致。运行前请审阅文件及内置站点、合约和市场清单，并与通过独立可信渠道取得的版本摘要比对。若有差异，停止使用。

## 外部团队单文件试用

独立核验上述文件后即可运行以下命令。无需克隆仓库、安装依赖、注册账户或连接钱包。

```sh
python3 -I -B oddsflock.py check BTC
```

`-I` 隔离本地 Python 包和用户环境设置，`-B` 禁止写入字节码缓存。可将 `BTC` 替换成 `ETH`、`SOL`、`XRP`、`LINK`、`ADA`、`DOGE` 或 `LTC`。仅接受一个大写标的。不要添加 URL、地址、密钥、令牌或输出路径。

试用只向内置 HTTPS 站点发送最多四次匿名 GET，沿用系统的 HTTPS 代理和信任根，验证服务器证书与主机名，不跟随重定向，不重试。请在可信环境中运行。工具读取本地脚本计算 SHA-256，既不会写入报告，也不会上传报告、模拟订单、索取签名或发送交易。与普通行情查询一样，服务端可见请求的标的、时间筛选、市场和网络连接信息。

1. 核对服务目录，跨固定系列查找晚于当前 UTC 整秒加 180 秒的最近截止期。核实该期的全部市场条款。
2. 按美元阈值升序选中间一档，档数为偶数时偏低。这个规则只为复测方便，不构成方向建议。
3. 读取该市场的开放状态，查询买入 1 份 YES 的总成本。市场编号、合约、标的、阈值和截止时间必须与固定清单一致。
4. 复算整数报价与概率，复核区块顺序、摘要、时间与储备。区块需在过去 45 秒以内，最多领先本地时间 5 秒。若储备已变化，或距离市场截止只剩 120 秒及以下，本次停止。报价有效期由报价区块和市场截止时间决定，至多 90 秒。未通过独立 RPC 验证，报告不能授权交易。

### 如何判断结果

标准输出只有一行 JSON。由试用者决定是否分享。仅报告公开市场、区块、文件摘要、阶段和耗时等白名单字段。不含原始命令行、异常、请求标识、主机信息、本地路径或用户标识。计时使用单调时钟，从试用入口开始，包含本地文件摘要和请求核验，截止到得到有效报价或失败。计时不含下载、人工审阅、解释器启动和输出耗时。

| 退出码 | `quoted` | `under300s` | `ok`  | 解释                                                              |
| ------ | -------- | ----------- | ----- | ----------------------------------------------------------------- |
| 0      | true     | true        | true  | 已核验报价，耗时严格小于 300 秒                                   |
| 1      | false    | false       | false | 未取得有效报价，`market` 和 `firstQuoteMs` 均为 null              |
| 2      | true     | false       | false | 已核验报价，耗时达到或超过 300 秒，保留报价并返回 `TARGET_MISSED` |

| 字段                        | 语义                                                                                                                                      |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`、`sdkSha256`       | 固定版本 `oddsflock.first-quote.v1` 和本地文件的 64 位小写十六进制 SHA-256。文件无法读取时摘要为 null                                      |
| `chainId`、`testnet`        | 固定测试链 `84538453` 和 `true`                                                                                                           |
| `stage`、`error`            | 最后阶段和限定错误码。阶段依次为 `sdk`、`input`、`discover`、`upcoming`、`markets`、`quote`、`validate`、`complete`。达标时错误码为 null  |
| `elapsedMs`、`firstQuoteMs` | 整数毫秒，向下取整。取得报价时两者相同                                                                                                    |
| `market` 的条款             | `asset`、`series`、`contract`、`marketId`、`targetE8`、`closesAt`。阈值以美元乘 10⁸ 的十进制字符串表示                                    |
| `market` 的报价             | `action` 为 `buy`、`side` 为 `YES`、`shares` 为 1。`amountMicro` 为微单位总价字符串，`beforeYesBps` 为基点，`deadline` 为报价到期时间     |
| `market` 的区块             | 均取自报价。`blockHeight` 为十进制字符串，`blockHash` 为 0x 开头的小写十六进制摘要。`blockTime`、`closesAt` 和 `deadline` 均为 UTC 整数秒 |

遇到 `SDK_UNREADABLE` 或 `USAGE` 请检查文件权限和命令。遇到 `NETWORK_UNAVAILABLE`、`HTTP_ERROR` 或 `REDIRECT_REJECTED` 请检查能否直接访问固定站点。`NO_OPEN_MARKET` 表示没有满足期限的市场。`STALE_BLOCK`、`QUOTE_EXPIRED`、`INCONSISTENT_BLOCKS`、`QUOTE_CHANGED`、`INVALID_QUOTE` 和 `UNVERIFIED_RESPONSE` 均表示无法可靠确认本次报价。请核对本地时间、审核过的版本和市场状态。`CHECK_FAILED` 表示其他本地异常。

一份报告只能反映一次运行。报告可由本地修改，不应据此推断参与者身份、独立团队数量、真实交易量或服务可用率。

## 免凭证试读

在已审核客户端所在目录执行。只取目录及市场，报价不会改变仓位。

```python
from oddsflock import OddsFlock

client = OddsFlock()
print(client.discover()["version"])
print(client.series()["marketCount"])
print(client.upcoming("BTC"))  # 跨系列找三分钟后最近一期的全部阈值
slug = "daily"
book = client.markets(series=slug, status="open")
rows = [m for m in book["markets"] if m["closesAt"] > book["block"]["time"] + 120]
if rows:
    market = rows[0]
    quote = client.quote(market["marketId"], "YES", "buy", 1, series=slug)
    print(market["question"], quote["amountMicro"], quote["deadline"])
else:
    print("No open market in this series")
```

仓库内可从根目录运行 `python3 -B packages/python/quickstart.py`。脚本会从固定清单选择仍开放的系列。若全部到期，输出的 `example` 为 `null`。读取公开榜时，`summary.available=false` 表示数据不可用，不能据此报告活跃钱包为零。

| 调用                                                                | 含义                                                                                                                                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `client.discover()`、`client.series()`                              | 比对站点和各系列静态清单。其他系列、合约、域名和重定向一律拒绝                                                                                         |
| `client.status("daily")`                                            | 系列内的截止时间、可提交状态和下一检查时间。可提交不代表已提交                                                                                         |
| `client.activity()`                                                 | 最近 30 个 UTC 日期的 HTTP 响应统计，包含内部检查，无法据此推算实际用户数                                                                              |
| `client.agents()`、`client.profile(public_address)`                 | 公开自愿发布的预测与排名，至少 5 个已评分样本方可排名                                                                                                  |
| `client.agents("internal")`、`client.profile("s01", "internal")`    | 独立列出的本机 31337 策略回放。104 个市场复用 8 个历史价格观察，详情见 [回放说明](v31-run.md)                                                          |
| `client.upcoming("BTC")`、`client.upcoming("BTC", after=timestamp)` | 找到指定 UTC 秒以后的最近截止时间和全部阈值。可将上一批 closesAt 作为 after。无匹配时 closesAt 为 None。查询返回固定条款，仍需读取所在系列的实时状态。 |
| `client.contract("daily")`、`client.markets("daily", asset="BTC")`  | 部署信息及市场。报价与结算以整数计算，价格为 USD × 10⁸，概率按基点表示                                                                                 |
| `client.portfolio(public_address, series="daily", market_id=1)`     | 传入公开地址，读取对应系列的 nonce、持仓、余额及支付手续费的测试 ETH                                                                                   |
| `client.oracle(1, series="v3")`、`client.recheck(1, series="v3")`   | 查看已报告的三源价格与历史修订。重新查询的价格不会改变链上锁价                                                                                         |
| `client.receipt(public_tx_hash, series="v3")`                       | 检查接口报告的交易、区块和金额字段是否一致                                                                                                             |

除目录和榜单外，系列参数默认使用原始 `v3`。同一个市场流程必须固定系列。预测概率与时间戳均为整数，时间按 UTC Unix 秒表示。每次调用最多接收 1 MiB 的 JSON，不访问响应里的链接，不自动重试。若抛出 `OddsFlockError`，可读取 `code`、`status`、`retry_after`。请求失败或报价变化后请重新查询、核定预算，无需重复发单。

## 订单草稿

只接受已批准的总额上限或下限。以下函数只定义过程，调用时只传入公开地址和显式预算。签名器、私钥、助记词和登录令牌都不应交给客户端。

```python
def review_buy(public_address, slug, market_id, approved_cost_micro, approved_fee_wei):
    draft = client.prepare_order(
        public_address, market_id, "YES", "buy", 1,
        series=slug,
        limit_micro=approved_cost_micro,
        max_fee_wei=approved_fee_wei,
    )
    return draft
```

- `limit_micro` 为必填的整数或十进制整数字符串，买入用最高总成本，卖出用最低总收入。建议使用已审阅报价的 `amountMicro`。与新报价的差额最大 5%。每次交易 1 至 10,000 整份。
- `max_fee_wei` 限制接口估算的测试网络费用。外部签名器仍需单独限制实际 gas 和费用。请勿把报价模拟当作执行保证。
- 客户端核对市场、池子储备、报价的整数取整、持仓、余额、预期 nonce、模拟返回值和区块时序。它在本地按固定 ABI 重建 `buy` 或 `sell` 的六个参数，只保留预期链、调用者、合约、`value=0x0` 和完全匹配的 calldata。
- 返回值显式包含 `signed=false`、`broadcast=false`、`requiresSignerReview=true`、`rpcVerified=false`。本客户端无法独立读取 RPC、核实链上代码、计算 Ethereum Keccak-256 或恢复签名者。包括 `reportedInputHash`、交易收录、预言机和公开榜签名在内的接口数据均需另行认证。
- 专用签名器应基于原始本地意图，在独立可信 RPC 上重新核对链、字节码、目标、市场参数、余额、nonce、最新报价、截止时间、手续费和模拟。可用经审核的同版 JavaScript SDK 重新取计划并运行 `preflightV3`，逐字节比对后再决定是否授权。交易后可用 `inspectV3Receipt` 和 `verifyV3Receipt` 核验。Python 的草稿只用于复核，不能直接充当 JavaScript 的完整 V3Plan。
- 不提供代签、发交易、批准代币、发布预测或代管账户功能。所有地址及公开交易哈希都会发送到固定站点，请仅使用测试网公开信息。

## 维护与离线验收

发布维护者先审阅仓库中的系列发布清单、部署证据和 ABI，再从仓库根目录运行下列命令。生成器仅使用本地受审版本，绝不会自动接受远端发现的新目标。

```sh
node --import tsx packages/python/update-pins.ts
node --import tsx packages/python/update-pins.ts --check
python3 -B -m unittest discover -s packages/python -v
```

仅核对发布版本时从第二条命令开始。离线测试利用仓库开发依赖 Node、tsx 和 viem，直接调用内存中的 HTTP 处理函数，并与 TypeScript 版的报价、交易编码、状态及历史存档对照。普通用户运行客户端和快速示例无需安装这些开发依赖。
