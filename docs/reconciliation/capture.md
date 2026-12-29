# xtxpleasecallme 公开买入补采

[事故专项审计](xtx.md)仍为 D，`INCOMPLETE`。这里采集的是**本次重新取得的公开观察**。即使双向逐行一致，或碰撞数字与历史陈述相符，也不能证明旧原件完整、独立成交笔数、链上现金流或月榜收益。报告固定保留 `RECAPTURE_ONLY`、`originals=NOT_ASSESSED`、`chain=UNVERIFIED`、`regression=BLOCKED` 和 `eligible=false`。原始材料单独走 `npm run --silent audit:xtx`，不能把补采页复制为原件。

## 运行与续采

在仓库根目录用 Node 24 和本机依赖。先查本地状态，决定本轮可用的公开请求数。以下例子中只有 `fetch` 会联网。

```sh
node --import tsx scripts/reconciliation/capture.ts status xtx-20261229-01
node --import tsx scripts/reconciliation/capture.ts fetch xtx-20261229-01 1
node --import tsx scripts/reconciliation/capture.ts status xtx-20261229-01
node --import tsx scripts/reconciliation/capture.ts fetch xtx-20261229-01 40
node --import tsx scripts/reconciliation/capture.ts replay xtx-20261229-01
```

- 采集名限 1 至 64 个小写字母、数字或连字符。只用同名续采，等 `retryAt` 指示的 UTC 秒到达后再执行。请求上限每次明确给出 1 至 500，所有网络尝试含超时和重试都占用预算。已收页不占预算。脚本只领取同名任务，普通 `work-once` 跳过手工补采。无后台循环。若执行中租约已过期或被接替，旧任务不再发请求或提交收页，返回 `LEASE_LOST`，已收响应仍保留原文。
- 默认请求间隔至少 500 毫秒，单次超时 12 秒，响应最多 16 MiB。对传输失败、408、429、500、502、503、504，单次读取最多尝试 3 次。遇到长于 15 秒的 Retry-After 立即归还队列。自动退避与服务端要求取较大值。真实任务连续失败 8 次转复核。已有进展时预算用尽不累计失败次数。
- 一个批次先取得合格新页再遇到暂时失败时，保留进度并重新计算连续停滞次数。在已有页上反复重放不能重置失败计数。进入秒级队列的正等待时间额外向后取 1 秒，防止截掉不足一秒的部分。
- 同一公开证据库中的命令共享主机等待期限。收到非成功响应的正等待时间或 429 时，在读取响应正文之前持久化更晚的截止秒。即使错误正文过大、损坏或采集中断也不会提前重启。按顺序运行月度与[两分钟短窗](incident-activity.md)采集。处于冷却时，新一轮命令会在联网前返回 `SOURCE_COOLDOWN`、`retryAt` 与 `requests=0`。两项 Polygon 命令也共用两个节点的最晚期限。该状态只用于调度，不构成回执。读取旧证据和离线复算不需要等待。
- 先 DESC 后 ASC，各最多 512 页，每页 500 条。若实际是 89,636 条且除末页均满，两向共需 360 次成功读取。此数仅用于估算，不作为终止条件。
- 新采和普通全成交使用不同的流标识。数据留在 `.px-lab/reconciliation/public.sqlite`，不读取、不写入 `.px-lab/xtx41`。本地库含上游原文和不透明游标，按[证据库备份流程](operations.md)保管，勿直接公开。
- `status` 只查看队列与收页数。`replay` 以零预算复验已有页、原请求绑定、正文摘要、断点和顺序。完成的采集再核对结果与任务摘要。采集时间必须不早于窗口结束、不得晚于当前时间，按页和方向单调不减。采集中断后，收页事务可能比上次断点多，恢复时校验已确认的全部前缀。中间页断裂或末页消失时停止，不用新响应补写旧页。

## 如何判读输出

| collection | 含义与处理                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------ |
| PENDING    | 该名称没有记录，尚未取数                                                                   |
| PAUSED     | 查看 `reason`、`retryAt` 和 `attempts`，按同名和新预算续采                                 |
| BUSY       | 同一任务有租约，等当前工作完成或租约到期                                                   |
| RECORDED   | 仅在状态查询时表示已有结果，需运行 `replay` 复验                                           |
| REVIEW     | 出现结构错误、方向或重数不一致、不可用金额、断点损坏、永久错误或重试用尽，保留原库人工核对 |
| MATCHED    | 两向非空公开买入观察逐项重数一致，报告金额均为正，无短编号，原始事故和账本门禁仍然关闭     |
| ERROR      | 参数、文件或本地存储异常，检查允许路径与文件身份                                           |

命令退出码 0 仅表示本轮 `MATCHED`，2 表示尚未完成复验或需复核，1 表示运行错误。每轮输出给出 `requests` 实际消耗，`progress` 分方向列出页数、是否到末页、首末采集时间和字节数。遇到失败只输出有限的原因代码及可用的证据摘要 `ref`，不打印上游正文、URL、游标或异常文本。遇到访问限制先核查权限和服务状态，不通过变更采集名重复试探。

## 数据范围与精度

仅 30 天买入补采允许原样保留站点已观察到的短条件编号（`0x03` 后恰好 60 个十六进制字符）。原始正文不改动，比较时统一字母大小写，绝不补零、转成链上条件或发起条件查询。两向逐行核对仍包括该字段。只有 `DESC` 计入 `summary.unsupportedConditionRows`，无此类行时省略该字段，以兼容旧收据。两向一致但仍含短编号时返回 `REVIEW` 和 `UNSUPPORTED_CONDITION`，如同时存在不可用金额则优先报告 `BUY_AMOUNT_UNUSABLE`。双向不一致仍报 `PAGE_MISMATCH`。账本、历史原件和两分钟固定样本的格式检查保持严格。

固定钱包 `0xad5353afe30c2da57709e2704ef3ccdcf67eef24`，UTC 区间 (2026-11-28 12:08:44, 2026-12-28 12:08:44]。只读请求 `https://data-api.polymarket.com/v2/activity`，每页携带相同的 `user`、`type=TRADE`、`side=BUY`、`start=1795867725`、`end=1798459724`、`limit=500`、`exclude_deposits_withdrawals=false` 和对应 `sort_direction`。后续页只传服务端返回的 `cursor`，要求 `has_more` 与非空 `next_cursor` 一致。参数和分页约定对照[官方 TypeScript SDK](https://github.com/Polymarket/ts-sdk/blob/4e6c363532876956054865efe5648f4b5e4e2f93/packages/client/src/actions/activity.ts)、[分页定义](https://github.com/Polymarket/ts-sdk/blob/4e6c363532876956054865efe5648f4b5e4e2f93/packages/bindings/src/data/envelope.ts)及[Python SDK](https://github.com/Polymarket/py-sdk/blob/8d7f6a75524375a5fcbf08cea9d137c0d262021a/src/polymarket/_internal/actions/data.py)。新采随 SDK 发送方向参数并实测行序，已有普通全成交请求格式保持不变。

- `summary.enumeration` 是按交易哈希、条件、代币、时间、方向、数量、原始价格数值和报告金额组成的逐行摘要多重集的摘要。相同行出现几次就保留几次。同一游标重试不会新增一页。同一来源双向都漏掉的交易仍可能遗漏。要排查索引滞后，可在取得独立复采预算后另建一轮并对比两个 `enumeration`，另查链上完整日志与库存。
- 新采的数量、价格和金额若以 JSON 科学计数法出现，按原始数字文本移动小数点，并执行相同的精度及大小检查。不会先转为浮点再做账本核对。引号内的字符串、重复键和无法精确表示的微单位金额仍会阻断。该处理仅适用于公开补采，不放宽历史账本规则。
- [SDK 样本](https://github.com/Polymarket/py-sdk/blob/8d7f6a75524375a5fcbf08cea9d137c0d262021a/tests/fixtures/data_v2/activity.json)含 `0.9300000035` 等超过六位小数的报价。新采以精确十进制值比较，`subMicroPrices` 计数超过六位的报价。严格账本仍拒绝不能无损换成微单位的输入。数量与报告金额必须能精确换成微单位，缺少金额不以价格乘数量代填。另以应用的 tradePage 核对原始 JSON 类型和数值，大小或金额不能无损往返时转人工复核。
- `summary.simulation` 仅模拟旧应用的微单位价格键，按 DESC 首次出现保留，输出旧键损失、相关行数和十进制金额。若无可用金额，总额不可据此认定。与历史陈述的逐项比较在 `matches`，均不构成审核通过。相同观察可能来自多笔成交或页间重叠，需用带日志序号的链上回执核实。

离线回归命令为 `node --import tsx --test tests/unit/reconciliation-capture*.test.ts`。测试只用临时证据库与本机响应桩。

## 隔离压力测试

```sh
node --import tsx tests/audit/reconciliation-capture-scale.mjs --isolated
```

此命令强制使用 SQLite 内存库和合成响应，关闭真实 fetch。固定钱包与时间仅用于匹配采集器的请求范围，交易哈希、金额序列和重数全部人工构造。每隔 277 行重复前一条，故意与历史陈述的损失数不同。断言两向各 180 页、360 次桩请求、0 次外联、89,636 条高精度价格、旧键损失 323 条、碰撞行 646 条、无额外误标、离线重放 0 请求且结果一致。未写评估或原件，不能用于钱包结论。标准输出的 `captureMs`、`replayMs`、`peakRssKiB` 仅衡量当次本机处理，未计真实限流和网络耗时。
