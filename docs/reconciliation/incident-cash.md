# 事故钱包的 Polygon 现金核对

[事故专项](xtx.md)给出两个待核高度及余额。此步骤只测试两个独立域名对同一合约、同一钱包、同一窗口的公开回答是否一致。两个域名可能共享基础设施，无法据此证明节点相互独立。合约身份、代理实现和历史版本仍须单独复核。

## 一次采集与离线重放

使用 Node 24。在允许访问两个公开节点、已核定预算的隔离环境中运行。`fetch` 后的数字是**每个节点**的请求上限，1 至 48，含传输重试。每轮独立观察，不把上次的旧响应接到本轮。`replay` 只读归档，参数为先前输出的 64 位十六进制收据编号。受管环境需要原有 HTTP 代理时可给 Node 加 `--use-env-proxy`，保持证书校验。

```sh
umask 077
node --import tsx scripts/reconciliation/incident-cash.ts fetch 16
node --import tsx scripts/reconciliation/incident-cash.ts replay "$RECEIPT"
```

固定来源为 `polygon-bor-rpc.publicnode.com` 和 `polygon.drpc.org`，依次读取。没有输入 RPC 地址、账户凭据或提交交易的通道。收据与原文仅写入[补采器](capture.md)使用的本地公开证据库，不改规范区块索引、评估、审批、投影或账户。

若同一归档内任一 Polygon 节点仍在等待，现金与[三笔交易回执](incident-fills.md)的采集命令会在启动时返回 `SOURCE_COOLDOWN`、`requests=0` 和最早可重试 UTC 秒 `retryAt`。当轮若出现带正等待时间的最终失败，按节点查看 `retryAfter`，以该失败响应归档秒加等待秒数再加 1 秒计算 `retryAt`。重放不会消耗请求或延长等待。

## 新旧收据的读取顺序

新版 `receiptVersion=v2` 在每个节点先验证四个边界区块头。即使该节点缺少历史合约状态，也能保留两个时点的区块观测。无重试时每端 6 次请求可观察边界，完整核对仍需 16 次。每端预算 1 只能检查链号。

| 每端调用序号 | 读取内容                                                                        |
| ------------ | ------------------------------------------------------------------------------- |
| 1–2          | 确认链号 137 和最终确认头 `finalized`                                           |
| 3–4          | 期初 2026-11-28 12:08:44 UTC，候选高度 98108164 及后继 98108165                 |
| 5–6          | 期末 2026-12-28 12:08:44 UTC，候选高度 99836127 及后继 99836128                 |
| 7–11         | 期初[候选 pUSD](sources.md) 字节码、`decimals`、`balanceOf`，再读期初两个区块头 |
| 12–16        | 同样核对期末合约和两个区块头                                                    |

旧版 `receiptVersion=v1` 仍按期初区块头、期初状态及重读、期末区块头、期末状态及重读的顺序回放。原型阶段只有链号网络失败的记录也只能回放为失败。收据版本绑定原请求，不按返回条数猜测顺序。每条记录复验节点、RPC 序号和调用参数、原文摘要、采集时刻及先后关系。同轮中重读同一高度也不能复用第一次的响应。离线回放不补读缺失资料。复核时应另存受保护的收据，单靠本地归档无法独立证明来源。

## 如何判读

- `nodes[].headers` 分节点保留链号、最终确认头及 `opening`、`closing` 两对区块头。每对的 `before` 和 `after` 分别为候选区块和后继，列出高度、UTC 秒 `at`、哈希和父哈希。缺失为 null。出现单个区块头不能证明该高度恰好位于截止点。
- `boundaryChecked=true` 要求该对区块头满足 `before.at ≤ 截止秒 < after.at`、父哈希衔接和最终确认高度条件。`rangeChecked=true` 还要求两端顺序一致。这些标记只描述该节点的初读。`rechecked` 只有状态读取后两头复读一致才为 true，发现变化为 false，尚未完成为 null。发现重组或缺失时不要用初读替代复查。
- 候选合约必须返回六位面额和完整 32 字节余额。两个节点必须分别完成全部步骤，并交叉核验期初和期末区块头、后继、代码摘要及余额。最终确认头同高时必须一致，相邻时必须衔接。相隔更远不能证明整段祖先关系。数值块标签的前后检查不能替代状态证明。
- 单端状态缺失、超预算、重读失败或传输失败等为 `INCOMPLETE`。即便另一侧所有状态可读，仍然 `observation=null`，不输出任何单侧余额或差值。两份完整观测冲突为 `DISAGREEMENT`，无法验证输入为 `BLOCKED`。合约代码跨期变化要求 `CONTRACT_REVIEW`。仅 `OBSERVATIONS_AGREE` 退出 0。`matchesReportedBalances` 只对照原陈述的 11,072.327360 与 40,994.501843。

所有结果固定 `decision=D`、`eligible=false`、`profit=null`。余额差可能来自交易、转账、跨钱包对价或兑付。真实月收益仍缺完整流水、期初库存、历史价格、身份和成本归属及[原始材料](operations.md)。零余额、零利润和未知不可通用。

[双节点测试](../../tests/unit/reconciliation-incident-cash.test.ts)只使用内存库和合成 RPC 数据，不提供真实区块或余额证据。真实钱包登录仍受 AUTH-01、AUTH-02 阻断。未测试连接、签名、扩展或移动真机。

```sh
node --import tsx --test --test-concurrency=1 tests/unit/reconciliation-incident-cash.test.ts
```
