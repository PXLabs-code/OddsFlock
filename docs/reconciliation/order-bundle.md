# 独立订单的离线组装和就绪检查

仅供受信任的私库操作者使用。命令不发请求、不领取任务、不批准、不暂存、不发布。在仓库根目录使用 Node 24。先确认档案库已静止，工作目录和清单仅受信任的操作者可写。

```sh
TSX_DISABLE_CACHE=1 node --import tsx scripts/reconciliation/order-readiness.ts status
TSX_DISABLE_CACHE=1 node --import tsx scripts/reconciliation/order-readiness.ts check jobs.json
```

入口只读 `.px-lab/reconciliation/public.sqlite`。没有 WAL 或 WAL 为 0 字节时才可用。SQLite 使用 `immutable=1` 和只读模式，检查前后核对主文件和旁文件身份、大小、时间及旁文件摘要。检测到非空日志、文件变化或链接就拒绝。写入者可能恢复时不要运行，不能删除日志或强制忽略 WAL。

- `status` 只看全库摘要。`sources` 表示各来源存在状态码 200 的记录，`completedDayJobs` 是各类历史单日任务完成数。`recentAssessments` 与 `recentOrderHeads` 统计截止时间在最近 120 秒内、未撤销的 VERIFIED 评估及未过期的最新本地订单暂存记录。这些计数不证明属于同一钱包，也不证明原件、生产发布或消费成功。此模式始终返回 `MANIFEST_REQUIRED`，退出码 2。
- `check` 只接受 `.px-lab/reconciliation/inbox/` 下单个权限 0600 的普通 JSON 文件。仅当 `stageable=true` 时退出 0，其他结果退出 2。`pending` 按用途计待审核的不同凭证，`incomplete` 计缺段或重叠的日志过滤方向，`remainingSeconds` 是至失效的秒数。`newOrders` 仅在已核实并覆盖检查点时计数，未知为 null。

## 清单和证据

按 [OrderJobs](../../scripts/reconciliation/order-jobs.ts) 填写私有清单。任务引用使用已完成的 `capture/` 任务 ID。所有任务属于同一 `wallet`、同一 `day` 和 UTC 整数秒窗口 `(end-86400,end]`。`checked` 来自实际消费者的上次检查点，不可为通过检查而前移。任务命令、分叉版本、完成状态与结果摘要均须一致。

| 字段 | 取值和审核范围 |
| --- | --- |
| `activity` | 完整 ASC 与 DESC 的 TRADE 原页，保留重复行。逐笔匹配交易、整秒时间、代币、方向、份额、毛额，再复核价格和条件。 |
| `anchors`、可选 `additionalNetworks` | 每个 Polygon 提供方各一个 anchors 任务。验证网络 137、两端块、后继和 finalized。 |
| `deployments` | 每项给出 code 任务和经复核的部署有效高度 start、through。核对实码和现金精度。 |
| `opening`、`closing` | 各提供 state 任务、库存原件引用 inventoryEvidence。仅支持已证实 otherAssets 和 liabilities 均为字符串 `"0"` 的范围，缺失时禁止补零。 |
| `discover`、`prehistory` | 当期六种钱包过滤方向连续覆盖，所有当期页均须在截止块时间后采得。期初另需从创世连续覆盖的 discover 任务数组或精确起点的已核验 checkpoint 评估 ID。期初有非现金资产时本适配器要求后者，沿用 FIFO 和移动成本。 |
| `receipts`、`valuations` | 每笔提供 Polygon 回执及 Blockscout 完整转移索引的 receipt 任务。每项估值指定 book 任务与 mid 或 bid，使用边界当时可用、深度足额的原始双边报价。 |

## 审核和发布边界

1. 私有执行端通过 `completedOrderMaterials(db, pins)` 提取原件引用，再调用 [prepareOrderBundle(db, materials, pins.checked)](../../scripts/reconciliation/order-bundle.ts)。只向独立审核员交付完整 bundle 和 digest。禁止将原文、任务清单、审批依据或身份信息上传应用库。
2. 审核员按[既有流程](operations.md)检查来源独立性、前史完整性、合约与经济归因，按本次输入摘要逐项记录批准。每次改变截止、内容或用途绑定都要重核。组装器不调用 `recordReview`。交易外的转移、奖励、合并、赔付和无法唯一归因的成交仍需单独处理。
3. 可信私库执行端再提取原件，用已审核摘要调用 `await stageReviewedOrders(db, materials, digest, pins.checked)`。重放评估并按实际截断后的范围核对检查点。同一摘要重试复用原代次，撤销或同截止冲突会阻断。暂存后另经[授权复制与撤销](dispatch.md)，本入口没有生产传输权限。若手工撤销上期检查点，须逐一撤回依赖它的已发布后继代次。现有触发器只撤销直接引用该评估的暂存记录。

独立金额为 VERIFIED 时仍可能缺少公开活动复核。订单另要求金额准入、逐笔公开记录匹配、非聚合、完整订单身份与卖出前库存。收益率准入不是订单前提。每代最多 600 行，不拆同秒。生成和消费都必须早于 `end+120`。截止后重新取得日志、等最终确认、独立审核与传输的用时均占用这个窗口。离线检查通过不保证实时持续发布。

合成测试可用 `node --import tsx --test --test-concurrency=1 tests/unit/reconciliation-order-bundle.test.ts` 复跑。
