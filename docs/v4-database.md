# OddsFlock V4.0 数据库设计

[产品需求](v4-prd.md) · [独立 Vault 资金模型](v4-vault-model.md) · [架构审查](v4-architecture-review.md)

**本机只保存 Agent 档案、关注和跟投意向。** 登记的地址是用户自报的 Polymarket 公开交易地址。意向金额表示用户愿意考虑的美元数，不能产生份额、账单、收益、资金占用或代客交易授权。

| 范围 | 数据库 | 可做的事 |
| --- | --- | --- |
| 当前本机版 | 独立 SQLite 文件，共三张表 | 登记与归档，保存和撤回关注或意向，按身份去重，重试后读取最新状态 |
| 未来独立 Vault | 仅有关系模型设计，尚无资金表或迁移 | 评审如何在取得授权后，核实外部资金、份额和损益，处理申赎与分成 |
| Polymarket | 站外唯一预测市场 | 提供市场、交易和事件结果。本站读取公开数据，不设置盘口、撮合、定价或裁决 |

## 一、本机登记库

[SQLite 表定义](../src/v4/registry/0001.sql)与[登记服务](../src/v4/registry/index.ts)可直接核对。从仓库根目录运行时，默认文件为 `.px-lab/oddsflock-v4-registry.sqlite`，可用 `ODDSFLOCK_LAB_DB` 指向专用路径。初始化仅接受空库，重开时识别 `application_id = 0x4f465247`、`user_version = 1`。遇到其他格式应保留原文件并拒绝打开。该文件与原站 D1、钱包、签名和测试网数据隔离。

### 表、约束和可见性

所有表均为 SQLite `STRICT` 表。时间使用 UTC 秒，布尔值为整数 0 或 1。除表中注明可空的列外，其余列均必填。

| 表 | 列 | 主键、外键和索引 |
| --- | --- | --- |
| `agents` | 文本 `id, creatorId, name, nameKey, description, polymarketAddress`。整数 `createdAt, archivedAt`，后者可空 | `id` 为永久 UUID 主键。地址、`nameKey` 各自全表唯一。索引 `creator_history(creatorId, createdAt)` 用于检查创建历史 |
| `preferences` | 文本 `agentId, viewer`。整数 `watching, intentMicro, acceptedAt`，最后一项可空 | 复合主键 `(agentId, viewer)`，`agentId` 外键指向 `agents.id`。同一人对同一策略最多保留一行 |
| `requests` | 文本 `viewer, requestId, digest` | 复合主键 `(viewer, requestId)`。摘要为规范化命令的 64 位十六进制 SHA-256 值，不保存请求正文 |

- **登记。** 身份限 `demo-a` 和 `demo-b`。公开地址必须是 `0x` 加 40 位十六进制字符，全零地址无效，存储时转小写。文本先做 NFC 规范化、去首尾空白，名称 2–32 个 Unicode 码点，简介 1–180 个。拒绝控制字符、方向控制符和换行。名称另取 NFKC 后的小写值作唯一键。成功登记至少相隔 604,800 秒，同时最多 3 个未归档策略。历史登记全部计入冷却。
- **关注和意向。** 两者分别设置。禁止创建者自关注、自跟投。正数意向每次都需显式确认风险，覆盖原数额，`acceptedAt` 记录本次确认时间。`intentMicro` 为 0 至 9,007,199,254,740,991 的整数，每 1,000,000 单位表示 1 美元意向。设为 0 时撤回并清空确认时间。两项均为空时删除该行。
- **归档。** 仅创建者可归档。触发器禁止改绑、删除登记或撤销归档，永久保留原名称和地址。归档时在同一事务中清空该策略所有意向，保留已有关注，允许取消，拒绝新增关注和意向。该规则只适用于本机意向。
- **读取。** `watchers` 统计关注人数，`intentCount` 统计正数意向人数，`intentMicro` 在 V4.1 有正数意向时返回 null，无人表达意向时返回 0。仅当前身份获得自己的 `watching` 和 `myIntentMicro`。两个演示身份可切换，切换后可查看该身份的金额，不能据此声称有公网隐私保护。

### 事务和恢复

每条写命令先校验允许的字段、身份和数值，再以 `BEGIN IMMEDIATE` 获取写锁。在锁内检查请求号，复核地址、冷却、名额和权限，写业务行与请求摘要，读取响应快照后一次提交。开启外键和 `synchronous=FULL`，锁等待上限 5 秒。并发抢同一地址时，只有一条登记生效。

同一身份携相同请求号重试，规范化内容一致则返回**当前快照**。旧的意向请求即使晚于撤回到达，也不会重新设置意向。同号异义返回 `IDEMPOTENCY_CONFLICT`。操作失败整体回滚，繁忙或结果未知时保留原请求号，重开同一文件后可安全核对。文件丢失会同时丢失本机记录和幂等保障。备份应使用一致性快照，恢复副本需先检查库标识、完整性、外键和聚合数。

公开地址的 PnL、已平仓 ROI、曲线、持仓和参考榜均不写入上述三表，也不由意向推导。数据缺失按[统计规则](v4-prd.md#4-统计和排名规则)单独标记。当前库能回答“现在有多少意向”，无法还原历次修改轨迹、历史排名或真实转化。

## 二、未来独立 Vault 关系蓝图

**从本节起均为未来设计，未创建相关表。** 启用前须另行完成适用地区、资金授权、托管、外部服务、地址控制权及安全审查。不能把演示用户、公开地址的历史盈利或意向表导入为资金、授权或期初权益。即使将来获准，市场交易、头寸处置和结果确认仍发生在 Polymarket，数据库仅核算有证据的外部事实。

建议在独立的事务型关系库中划分身份、权益、外部证据、容量、账簿等权限域。每个经准入的 Agent 绑定一个永久 Vault 编号，每个 Vault 只使用一个已明确精度的结算资产。需要独立的外部账户或可验证隔离的子账户。无法证明资产归属与隔离时不开放申购。

### 主体和权益关系

```mermaid
erDiagram
    principals ||--o{ verified_agents : "核验创建者"
    verified_agents ||--o{ strategy_versions : "留存版本"
    verified_agents ||--o| vaults : "独立资金池"
    vaults ||--o{ dealing_windows : "可核算窗口"
    vaults ||--o{ subscriptions : "申购"
    principals ||--o{ subscriptions : "申请"
    subscriptions ||--o| vault_lots : "确认后建批次"
    vault_lots ||--o{ lot_closes : "逐批核算"
    dealing_windows ||--o{ lot_closes : "固定截止点"
    lot_closes ||--o| fee_accruals : "新增盈利分成"
    vaults ||--o{ redemptions : "赎回"
    redemptions ||--o{ redemption_lots : "拆到批次"
    vault_lots ||--o{ redemption_lots : "对应持有人"
    subscriptions ||--o{ capacity_reservations : "预留"
    depth_budgets ||--o{ capacity_reservations : "共享深度"
```

下文省略公共的创建时间和审计编号。业务主键使用不可复用的 ID。所有池内对象都带 `vault_id`，父表给出 `(vault_id, id)` 唯一键，子表通过相同池号的复合外键引用。涉及份额归属时外键再包含 `owner_id`，防止拿另一个池或另一个人的批次申请赎回。对所有引用列建立配套索引。跨池共享的容量资源只用于约束总量，不允许转移池间资产。

| 表 | 关键列与引用 | 约束和查询路径 |
| --- | --- | --- |
| `principals`、`verified_agents` | 主体 `id, verification_ref, status`。策略 `id, creator_id → principals, public_address, proof_ref, verified_at` | 核验记录和公开登记编号可追溯，地址唯一。主体敏感资料独立保管。核验失败不能创建 Vault |
| `strategy_versions`、`vaults` | 版本 `agent_id, version, manifest_digest, valid_from`。池 `id, agent_id, asset_id, asset_scale, fee_bps, state, policy_version` | `(agent_id, version)` 唯一，`vaults.agent_id` 唯一。版本只追加，历史绩效不能随升级重置。费率与资产固定 |
| `dealing_windows` | `id, seq, cutoff_at, strategy_version, reconciliation_id, state, opening, gross, fee, net, next_equity, nav_num, nav_den` | `(vault_id, seq)` 唯一，每池最多一个未提交窗口。已提交窗口不可重算覆盖，按序号查历史 |
| `subscriptions` | `id, owner_id, kind, requested_amount, confirmed_amount, terms_ref, receipt_id, window_id, state` | `kind` 区分创建者本金与外部跟投。确认凭据唯一，资金来源和申请人匹配。按池、状态、受理时间和 ID 排队 |
| `vault_lots` | `id, owner_id, subscription_id, opened_window_id, closed_window_id, principal, units, hwm, fee_bps` | 每笔已接受申购对应一个批次，`subscription_id` 唯一。对活跃批次建 `(vault_id, owner_id)` 条件索引。追加投入另建批次 |
| `lot_closes`、`fee_accruals` | 批次核算 `window_id, lot_id, opening_units, opening, hwm_before, gross, fee, net, hwm_after, next_units`。分成 `window_id, lot_id, payee_id, amount, journal_entry_id` | 两表均按 `(vault_id, window_id, lot_id)` 唯一，分成引用对应批次核算行。每个批次每个窗口至多一次正额分成 |
| `redemptions`、`redemption_lots` | 申请 `id, owner_id, cutoff_at, window_id, state, payable_amount`。明细 `redemption_id, lot_id, units, amount, remaining_hwm` | 同一申请与批次组合唯一。锁定批次后检查在途数量之和不超过有效份额。按持有人、状态检索 |
| `payables`、`payment_receipts` | 应付 `id, beneficiary_id, source_kind, amount, journal_entry_id`，关联赎回、退款或分成之一。回执 `payable_id, external_event_id, amount` | 用互斥外键约束唯一应付来源。外部支付凭据唯一，累计已付不得超过应付。未付项按池、到期时间索引 |

**计量。** 金额用结算资产最小单位的高精度整数，数量保留外部资产原始精度，份额按 18 位小数存整数。每份净值 NAV 用未舍入的分子、分母表示，分母必须大于零。费率以基点计。下例假定结算资产精度 6 位，不能据此假定美元意向、pUSD、USDC 可以等额互换。标的、代币或结算资产标识要包含来源、网络和合约等必要维度。

### 申购、分成和赎回的原子边界

1. **申请。** 核验主体、风险授权版本和独立资金凭据后，申购进入隔离待生效状态。仅预留容量，不计有效本金，生效前可申请撤回。赎回按有效批次登记意愿，申请后仍承担本窗口盈亏，未核算前不承诺支付金额。
2. **截止。** 窗口由 `pending` 转入 `reconciling`。独立外部执行方应已停止增加风险并确认撤单结果。按同一截止点复核未决指令、成交、持仓和现金。仍有已知未平仓或未兑付时，池进入 `reduce_only` 等待处置，窗口暂不提交。若有缺页、状态未知、差异或争议则冻结窗口，保留申请和持有人权益，披露等待原因。不得按榜单、市价样本或假定胜负清算。
3. **分账。** 可分配毛资产等于已核实池内现金减其承担的既有负债，待生效申购另行隔离。毛资产为负或期初总份额为零时停止清算并复核。按各批期初份额分摊，整数余数按余数降序、批次 ID 升序分配。创建者自有批次免分成。跟投批次仅对毛额超过历史最高净权益 `hwm_before` 的部分按约定费率向下取整。分成转应付，批次净额更新高水位。
4. **退出。** 先记录申赎前净权益，再将已确认赎回从对应净权益转为应付。全退结束批次。若将来支持部分赎回，剩余高水位按剩余净额占赎回前净额的比例向上取整，净额为零则结束批次。
5. **加入。** 复核容量和待生效资金，合格申购按受理时间和唯一编号逐笔全额复核，以窗口净值建新批次，不分享已结盈亏。未接受款项保持隔离并按条款转退款应付。窗口末将各批次净权益等值折算为每份 1 结算单位，保留折算前后份额和批次高水位。历史净回报链条不因折算重置。
6. **提交。** 锁定池、窗口、相关申请和批次，核实外部证据批号仍有效。批次核算、分成与赎回应付、份额变更、容量变化、复式凭证和窗口 `committed` 一次提交。此后收到外部支付回执，只冲减应付与现金，不能再次扣减权益。

每个窗口均须满足 `Σ批次毛额 = 毛资产`、`Σ批次净额 + Σ分成 = 毛资产`、`下一期权益 = 申赎前净权益 − 赎回应付新增 + 已接受申购`。以完整核算证据计算跟投净回报，另列于公开地址 PnL 和已平仓 ROI 之外。

池状态区分 `open`、`reduce_only`、`frozen`、`winding_down`、`closed`、`depleted`。只有开放状态可新增申购。退役须停止新增，经只减仓和有序退出，确认全部义务已履行再关闭。有外部持有人时管理人本金锁定，管理人退出须全池同窗有序退出。核实无持仓且可分配毛资产为零时保留终止记录，不计分成，不除以零净值，退还尚未生效的资金，禁止原池补资重开。申请归档不能直接销毁份额、应付款或异常记录。

### 容量和共享深度

| 表 | 核心信息 | 约束 |
| --- | --- | --- |
| `capacity_reviews` | `vault_id, as_of, policy_version, owner_limit, history_limit, liquidity_limit, platform_limit, approved_limit, evidence_ref` | 保存每次评估时点和输入。上限取四项最小值，再按扩容节奏收紧。缺少有效深度或授权则停止新增 |
| `risk_observations` | `vault_id, event_ref, observed_at, exposure, evidence_ref, status` | 已验证在险规模以外部独立事件为单位保留，按池、事件和观察时点唯一。排除重复统计和未核实规模 |
| `depth_budgets` | `id, token_id, conflict_group, side, price_band, observed_at, expires_at, source_ref, quantity, revision` | 同源流动性按冲突组、方向和互斥价档归集。正反向镜像不能算两遍。相同组、方向、价档和版本唯一 |
| `capacity_reservations` | `id, vault_id, review_id, budget_id, subscription_id, quantity, amount, state, expires_at` | 引用评估、共享预算和申请。按预算及有效状态索引，限制同一申请对相同价档重复占用。记录预留转已占用、释放或过期 |

多池竞争同一深度时，按固定顺序锁定冲突组、价档和池，使用可串行化事务复核既有占用与在途预留。新快照替代旧快照，先迁移或扣除未释放占用，不能累加两份深度。若深度下降，停止新增，重验排队申请，保留已有份额。预留只约束可接受规模，无法锁定 Polymarket 上的流动性或未来成交价，外部执行时仍须复核。

## 三、未来外部证据和复式账簿

[公开数据契约](v4-data-contract.md)说明了官网读数的用途。未来资金对账还需要经授权的完整外部账单、逐笔成交、托管记录和可验证的资金回执。公开榜单、累计盈亏曲线、前十条持仓都不能替代这些证据。无法取得足够证据时不应进入这套资金流程。

```mermaid
erDiagram
    vaults ||--o{ external_accounts : "独立外部账户"
    external_accounts ||--o{ source_batches : "截止批次"
    source_batches ||--o{ source_items : "原始证据"
    source_items ||--o{ event_links : "匹配证据"
    external_events ||--o{ event_links : "同一经济事项"
    external_accounts ||--o{ external_events : "账户归属"
    external_events ||--o{ external_fills : "逐笔成交"
    external_events ||--o{ movement_legs : "资产变动"
    source_batches ||--o{ account_observations : "现金与持仓"
    dealing_windows ||--o{ reconciliation_runs : "逐次核对"
    reconciliation_runs ||--o{ reconciliation_items : "逐资产差额"
    vaults ||--o{ journal_accounts : "会计科目"
    vaults ||--o{ journal_entries : "凭证"
    journal_entries ||--|{ journal_lines : "借贷明细"
    journal_accounts ||--o{ journal_lines : "科目归属"
```

### 从外部事实到可核算窗口

| 表 | 关键列、引用和唯一性 |
| --- | --- |
| `external_accounts` | `id, vault_id, provider, account_ref, network, valid_from, valid_to`。独立账户标识唯一。仅存外部引用和证明，不能存交易凭据或私钥 |
| `source_batches`、`source_items` | 批次引用外部账户，记录来源、截止范围、页游标、观测时间、完整性和最终确认状态。原始行按 `(batch_id, source_key, revision)` 唯一，保存受控证据引用及摘要，修订不覆写旧证据 |
| `external_events`、`event_links` | `id, account_id, economic_key, revision, kind, effective_at, recorded_at, correction_of`。同一账户、经济事项和修订版本唯一。关联表按证据和事项组合去重，让多份证据指向同一经济事项。按账户和生效时间索引 |
| `external_fills` | `event_id, order_ref, fill_ref, condition_id, token_id, outcome, direction, quantity, price, fee_asset, fee_amount`。账户与外部成交明细标识联合唯一，部分成交分行，方向按来源保留 |
| `movement_legs` | `event_id, leg_no, asset_id, signed_quantity, reason`。一项经济变动可含多种资产，按事项与行号唯一。数量、现金及费用分别入明细，已含费净额禁止再扣一次 |
| `account_observations` | `batch_id, asset_id, available, locked, pending, finality_ref`。按批次与资产唯一。区分总额、可用、占用和未决量，记录对应外部证明 |
| `reconciliation_runs`、`reconciliation_items` | 核对批次引用窗口和所用外部批次清单，记录起止点、版本与审核结果。明细按 `(run_id, account_id, asset_id)` 唯一，保存期初、变动、预期、实测、差额、异常原因和复核人。对未解决差异建条件索引 |

同一成交可能同时出现在外部成交单、资金记录和链上回执。先归并成唯一经济事项，再生成资产变动和凭证。单个交易哈希可能包含多笔动作，需结合网络、日志序号、资产和外部明细编号等证据核对。缺少稳定标识、同号不同内容或一条证据包含无法拆分的多项变动时转人工核查，不能按时间相近或金额相同直接合并。

每次核对使用同一截止点，先验证来源连续、分页完整、账户归属和确认状态。按 `外部账户 × 资产` 比较三个来源，即上期已核实余额加期间净变动、外部期末证明、内部账簿。未决项单列，不把冻结量重复加到已含冻结量的总额上。

| 核对对象 | 所需解释 |
| --- | --- |
| Polymarket 成交与仓位 | 按单笔成交量核对外部订单的成交、取消及未决结果。每个结果代币用期初数量加买入、减卖出，再计入外部拆分、合并、转移、兑换和其他有凭据的变动。独立核对实测数量和持仓明细 |
| 结算资产现金 | 期初现金加外部入账、卖出收入和兑换所得，减买入支出、已付费用及外部转出，再逐项计入有依据的其他净变动。隔离款、在途款与有效本金分别归属，待付款尚未转出时仍对应资产和负债 |
| 份额与负债 | 核对各批次净权益之和、应付分成、赎回、待生效资金与退款。已无头寸及未决事项时，剔除隔离账户后，核实的池内现金扣除其承担的既有未付义务应等于有效净权益。每项负债只扣一次 |

差额要求精确到原子单位。遇到数据缺口、事件回滚、持仓未结或无法解释的差额，保留最近一次可信窗口并标注时点。冻结新受理和受影响的计费、赎回定价与付款，记录处理人、原因、证据和恢复条件。

### 追加式复式凭证

| 表 | 约束 |
| --- | --- |
| `journal_accounts` | 每个池、资产、科目和适用的持有人或批次维度唯一。区分有效现金、隔离现金、头寸成本、待生效负债、持有人权益、分成应付、赎回应付、退款应付、损益 |
| `journal_entries` | `id, vault_id, seq, business_key, source_ref, window_id, effective_at, posted_at, reversal_of, previous_digest, digest`。每池序号及业务键分别唯一。来源通过受约束的外键关联外部经济事项、窗口分配或更正凭据。完整冲销只能发生一次 |
| `journal_lines` | `entry_id, line_no, account_id, asset_id, debit, credit, lot_id`。每张凭证内行号唯一，借、贷恰有一边为正整数，另一边为零。按池、科目、凭证编号索引 |

过账必须经受限入口，在提交时校验每张凭证至少两行、同一池同一记账资产借贷相等、所有来源与批次同属该池。头寸成本以池的记账资产记录，代币数量另由变动明细核对。禁止把代币份数和现金金额相抵，也禁止跨池平账。余额缓存可由已过账凭证重建。

**对应资金模型的复算。** 下表使用结算资产单位，假设精度为 6 位。表中节选关键分录，外部成交和各窗口完整损益分摊另按凭据入账。

| 业务 | 借方 | 贷方 |
| --- | --- | --- |
| 甲的 100 已由外部凭据确认，仍待生效 | 隔离现金 100 | 甲待生效负债 100 |
| 甲的 100 获准加入 | 有效现金 100、甲待生效负债 100 | 隔离现金 100、甲批次权益 100 |
| 创建者与甲各有 100，首窗毛额 240，分配净交易盈利 40 | 本窗损益 40 | 创建者批次权益 20、甲批次权益 20 |
| 甲首窗超高水位 20，按 20% 分成 | 甲批次权益 4 | 创建者分成应付 4 |
| 第三窗甲回到高水位，乙产生新增分成 | 乙批次权益 5.8 | 创建者分成应付 5.8 |
| 第三窗甲按净额全退 | 甲批次权益 116 | 甲赎回应付 116 |
| 外部已确认甲收到 116 | 甲赎回应付 116 | 有效现金 116 |

第三窗毛额 352，扣当窗分成 5.8 和甲赎回 116，池内剩余净权益 230.2。若累计分成 9.8 仍未支付，在甲收款后、没有其他资产负债的情况下，现金应为 240。以后支付分成时借记分成应付、贷记有效现金，批次权益仍为 230.2。

### 幂等、更正、恢复与权限

- **请求与重放。** `request_keys` 按主体、操作和请求号唯一，绑定规范化参数摘要与业务记录 ID。每次核算另用池、窗口、批次、动作形成唯一业务键。外部证据按自然键去重，付款按应付编号和独立回执逐项匹配。未知外部结果先查证，不能把本地事务提交当作外部付款成功。
- **失败恢复。** `inbox` 保存已接收证据的处理状态，`outbox` 在本地事务中记录待处理的核对与通知任务，消费者按任务 ID 去重。进程中断后从最后完整批次重新读取重叠区间，按唯一键重放。未提交窗口全部回滚，已提交窗口返回原凭据，不重复分成或转应付。资金与市场操作不在站内任务队列执行。
- **防篡改与更正。** 已过账记录禁止更新、删除和级联清除。记录按池顺序关联前一摘要并覆盖全部明细，定期将批次校验值和证据副本写入独立保管的只写一次存储。单库内的摘要链无法单独抵御管理员重写。迟到证据或外部修订采用双人复核、追加冲销和正确凭证，关联原窗口，保留更正前后的报告版本。
- **备份与复核。** 从一致性备份和日志恢复至隔离环境，核对外部独立校验值、凭证序号连续性、借贷平衡和逐资产差额，再重建余额、批次与未结队列。实测恢复时长、丢失区间和未决项，经复核后解冻。未核清的池保持隔离。
- **最小授权。** 身份服务独立保存核验资料。公开读只能访问脱敏投影。持有人仅可查看自己的批次和申请，创建者只能看到自身记录及合规的汇总。按主体和池实施行级隔离与复合外键双重校验。外部证据采集者只能追加证据，核算服务只能经受限入口过账，复核者不能独自发起并批准更正。Agent 无提款权，站内服务不持有外部交易或资产签名密钥。

## 四、设计验收

| 场景 | 应可核实的结果 |
| --- | --- |
| 本机并发登记、同号重放、重启和归档 | 同一公开地址只出现一次，撤回后重试旧意向不会恢复，归档保留原策略并清空意向 |
| 未核验的登记或历史收益 | 无权创建资金权益，意向金额、历史排名与公开交易者记录无法生成任何账簿凭证 |
| 不同时间入池、亏损回补和全退 | 从批次及各窗凭证复算[资金示例](v4-vault-model.md)，持有人净额、分成、赎回和剩余权益相符 |
| 多池争用同源深度、部分成交、断页或回滚 | 不重复占用同一流动性，不重复记账。证据不完整时暂停对应资金核算 |
| 过账中断、付款结果未知、恢复后重放 | 借贷平衡，付款单据可核对，已入账分成与赎回均不重复。无法解释的差额保留告警和冻结状态 |

后四项是未来资金设计的审查场景。本机可运行范围以登记库和公开数据读取为限。
