# 数据来源、字段及实测边界

核查日 2026-12-28 UTC。此处区分官方规范、已访问的网页、实际业务响应、隔离测试。证据均为公开地址与程序资料。未传递登录信息。未购买接口。

## 查验结果

| 来源 | 能复核的内容 | 仍缺的内容 |
| --- | --- | --- |
| A 官方 | 检索工具读取[当前规范](https://data-api.polymarket.com/v2/openapi.json)、[迁移指南](https://docs.polymarket.com/migrate/data-api-v1-to-v2)、[合约表](https://docs.polymarket.com/resources/contracts)、[链上索引说明](https://docs.polymarket.com/resources/onchain-position-data)、[负风险说明](https://docs.polymarket.com/concepts/negative-risk)、[个人页](https://polymarket.com/profile/0xad5353afe30c2da57709e2704ef3ccdcf67eef24)与月榜。已记录可见值和字段 | 本窗口业务 API 的原始响应、实际计分截止与全部页、数据延迟、相同钱包范围 |
| B Polygon | 已核对公开合约源码、事件签名、26 个候选地址的来源。钱包有窗口外三笔浏览器记录可与 ABI 比对 | 链号原文、两端规范块与最终性、合约部署和代理升级区间、代币精度、逐笔区块和完整节点回执、全量日志 |
| C 历史状态 | 已实现逐高度查询及双账本余额核对，日终估值只能辅助检查 | 原始历史状态及独立资产全集。候选 98108164、99836127 未获可靠块头夹定。不能把最近余额替作当时余额 |
| D 交叉来源 | [PolygonScan 公开样本](samples.md)与其他网页。已实现 Blockscout 逐回执代币变动多重集合校验 | 事故窗口内完整跨来源交易。浏览器、聚合平台、链上索引或两个 RPC 是否共享后端尚未证实。D 不是独立价格或控制人证明 |

工作区只开放软件包管理相关来源。访问官方文档与 Data API 的直接请求在代理 CONNECT 阶段被拒绝，HTTP 403 来自代理。网络范围调整未获批准。没有把这解释为平台返回业务 403。另用已提供的公开检索服务读取上述文档与页面。带钱包参数的实时接口、区块详情和 Blockscout 历史接口未取到可解析原文。详见[公开读取清单](evidence/public-read.json)。没有使用私钥、用户 Cookie、非公开 API 或未授权代理。本地错误与过期索引不证明服务在外部不可用。

## 官方字典与对照规则

[迁移指南](https://docs.polymarket.com/migrate/data-api-v1-to-v2)给出的 v1 退役日为 2026-11-02。以 [OpenAPI 3.1.0，文档版本 0.1.0](https://data-api.polymarket.com/v2/openapi.json) 为本次规范依据，基址为 `https://data-api.polymarket.com/v2/`。以下为对字段的解释。实际 API 行为仍需受控探测。当前 SDK 路径也已对照[官方 TS 实现](https://github.com/Polymarket/ts-sdk/blob/4e6c363532876956054865efe5648f4b5e4e2f93/packages/client/src/actions/portfolio.ts)。归档或滞后客户端仍引用 v1，不能用作当前服务可用证明。

| 资源 | 字段、限制及审计处理 |
| --- | --- |
| leaderboard | `time_period` 为 day/week/month/all。列表 `user_id` 为钱包，`pnl` 为 USDC，`volume` 为双边份数。默认综合、按盈亏排序，最多 1,000 行，竞争排名并列后跳号。带 user 返回单个对象及两个名次，0 或 null 不能当第一。有限期盯市扣流量，全部为已实现。列表可能跨刷新加漏行，游标不能证明一致快照。见[口径冲突处理](xtx.md) |
| user-pnl | `data.proxy_wallet`、`interval`、`fidelity`、`source_fidelity`、`points`。累计值用同钱包范围的精确两端相减。每点记录 timestamp、source_block。历史日频数据可能在更密的网格上沿用。查询活跃钱包时可能跨多个钱包。不得将相邻点平移代用 |
| activity | 用户维度。原交易字段 transaction_hash、proxy_wallet、token_id、condition_id、timestamp、type、side、size、price、usdc_size。size 为份，usdc_size 为金额。时间戳为 UTC 秒，start、end 均包含，所以取 start+1 与 end。省略起点或传 0 默认只回看三年，全史用 1。显式请求交易。充值提现需 exclude_deposits_withdrawals=false，TIP 单独显式请求。账户聚合时核对每行 proxy_wallet，外地址行不能混入目标 |
| trades | 用户查询才套用该窗口。taker_only 默认仅一方，核查明确请求 false，不能将买卖双方相加。组合明细另有 activity/combos、positions/combos。普通活动的 is_combo 仅标记。只有实际账本确认的成交用于模拟 |
| positions | OPEN 包括已结算未赎回的赢家。REDEEMABLE、REDEEMABLE_LOST、MERGEABLE 为筛选。CLOSED 为退出头寸，可能跨钱包。时间参数筛 last_event_at，缺该字段的会被排除。不得用在线持仓反推历史资产全集。未标记结果 999 不能解释为胜负 |
| positions/snapshot | 单钱包、闭合 UTC 日。cut 是次日零点，只含严格早于 cut 的区块，记录 closed_block 和 summary.positions。仅含超过 0.1 份的仓位。price_source 为 settlement、mark 或 basis，basis 会用均价代替缺失报价。avg_price 含入场费，普通 positions 均价定义不同。原生成本缺失也可能返回零。首次请求间隔至少 30 秒，需 gzip，跟随 cursor，按 module 与 asset 检重。没有可用日期时不得编造 |
| prices-history | token_id 查询。as_of 含该时点。明确区间为左闭右开，上限 15 天。timestamp 为实际观测时间或桶起点，resolution_seconds 为桶宽。最后一个零宽度点也可能来自截尾后的结算值。见[估值规则](accounting.md)。仅此接口的价格不能证明历史深度 |
| tokens / resolutions | 代币一次最多 50 个，或条件一次最多 10 个，未命中可以为空。保留 module、condition_id、structural_condition_id、outcome_index、opposite_token_id 和市场归属。resolved_at、resolved_block、payouts、来源、交易哈希与链上分子分母再核对，禁止用今日状态回填 |
| status | 既看 computed_at、age_seconds、serving.lag_seconds、最慢服务，也看 ingestion.chain_id、活动游标最慢区块和头部。未知延迟不填零。单次快照不能证明从未落后 |
| Gamma / CLOB | [市场发现](https://docs.polymarket.com/market-data/discover-markets)、[行情与订单簿](https://docs.polymarket.com/market-data/prices-order-books)、[费用](https://help.polymarket.com/en/articles/13364478-trading-fees)。Gamma 关联市场、版本和事件，CLOB 的 book 用于当时的模拟深度。fee-rate、奖励市场列表只供对照。历史实扣与返还靠回执和收支，不能按现行费率重算旧记录 |

### 收益字段

以下恒等式用于检查累计点内部一致性。见[官方 UserPnlPoint](https://data-api.polymarket.com/v2/openapi.json)和[实际解析器](../../scripts/reconciliation/references.ts)。缺失值保留 null。金额字段不合精度时单列，不能被四舍五入变成满足等式的输入。

| 字段 | 规范解释与核对 |
| --- | --- |
| realized_pnl | realized_market_pnl + realized_lp_pnl + realized_combo_pnl |
| unrealized_pnl | 敞口的盯市损益，期间要取变化 |
| position_pnl | realized_pnl + unrealized_pnl |
| sponsored_income | reward_income + yield_income + referral_income |
| wallet_income | maker_rebate + taker_rebate + sponsored_income |
| economic_pnl | position_pnl + wallet_income |
| settled_pnl | realized_pnl + wallet_income |
| fees、fees_refunded、fees_paid | fees 为带负号的扣费，fees_paid = fees + fees_refunded，仅供拆解 |
| trade_pnl | position_pnl − realized_lp_pnl − fees − fees_refunded，兼容图表撤回净费用影响，不能直接等同本系统扣净费用的交易收益 |
| cashflow_net | deposits − withdrawals，不能据此确定非现金流入的处理方法 |
| volume、volume_usdc、trade_count | 签单口径的累计成交份数、金额、笔数。不能直接拿作同期公开买入额 |

### 受控探测

[采集器](../../scripts/reconciliation/markets.ts)用小页对照升降序、收窄边界、下一页、畸形游标、offset 为 1、10000、10001 和重复请求。对照同一区间第二次冻结采集、状态时钟与链上重放才能检测滞后、静默截断。activity、trades 首屏上限按规范为 1,000。项目某些路径自行限为 500。规范要求游标保持同一过滤条件，offset 非通用分页方式，预期被拒绝。不得将猜到的最大页数当作穷尽证明。

| 行为 | 规范或预期 | 事故地址实际业务请求 |
| --- | --- | --- |
| start / end | 包含两端，逐条检查越界 | 无有效业务响应，未证实 |
| cursor、重复或失效 | 同一筛选与方向，has_more 与 next_cursor 同步，重复即停止 | 未证实 |
| offset | 规范不支持，不能解释为可按偏移深翻 | 未证实是否实际拒绝 |
| 重复、重试与跨页碰撞 | 逐游标字节摘要及双向多重集合 | 未取得源页 |
| 静默截断与超窗 | 升降序均闭合仍要核对链上逐交易金额和数量 | 未取得完整回执 |
| 延迟与补写 | 观察两次采集的相同窗口和 status | 未取得相同时点样本 |
| 历史粒度、日快照 | 有效时间、桶边界、持仓阈值和价格来源 | 未取得有效响应 |

合成探测覆盖在[测试报告](testing.md)单独列出。不能称为线上参数测试通过。

## Polygon 合约与版本证据

检查了 11 个 Polymarket 公开仓库的 37 个文件和 Circle Bridge Kit 1.17.7 的链配置。[来源清单](evidence/upstreams.json)逐文件保存版本、URL、大小和 SHA-256，列出每个地址的全部命中点。[校验工具](../../scripts/reconciliation/upstreams.ts)读取指定 Git 对象，未运行上游项目。下表每行给出一处可追溯的代码或配置，均为 Polygon 主网候选，**26 项历史有效区间全部未获链上独立确认**。未将反复出现的同一配置当成多个独立证明。

复查上游字节时，按清单逐项核对公开源码副本，使用包含对应 revision 的本地 Git 仓库。将每个仓库置于 `.px-lab/pnl-validation/upstream/<仓库名>`，Circle 官方 tarball 放在 `.px-lab/pnl-validation/circle/circle-fin-bridge-kit-1.17.7.tgz`。在副本具备这些材料后运行 `node --import tsx scripts/reconciliation/upstreams.ts`。本次输出与来源清单逐字节相同。交付包只含摘要、版本、来源与核对脚本，未再分发上游完整源码和软件包。

| 注册名 | 地址 | 用途或需检查的事件 | 来源和行号 |
| --- | --- | --- | --- |
| `pUSD` | `0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb` | 抵押现金 | [clob-client-v2 17,28](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L17) |
| `USDC.e` | `0x2791bca1f2de4661ed88a30c99a7a9449aa84174` | 桥接稳定币，旧抵押物 | [neg-risk-ctf-adapter 22](https://github.com/Polymarket/neg-risk-ctf-adapter/blob/f78b35b0863b4308a431ca307d06f49b2ea65e78/addresses.json#L22) |
| `USDC` | `0x3c499c542cef5e3811e1192ce70d8cc03d5c3359` | 原生稳定币，独立余额 | [circle 3059](https://www.npmjs.com/package/@circle-fin/bridge-kit/v/1.17.7) |
| `ctf` | `0x4d97dcd97ec945f40cf65f87097ace5ea0476045` | 旧 ERC-1155 账本与赔付状态 | [clob-client-v2 29](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L29) |
| `v1` | `0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e` | 旧交易所 | [clob-client-v2 25](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L25) |
| `negV1` | `0xc5d563a36ae78145c45a50134d48a1215220f80a` | 旧负风险交易所 | [clob-client-v2 16,27](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L16) |
| `v2` | `0xe111180000d2663c0091e4f400237545b87b996b` | 新现金费交易所 | [clob-client-v2 19,30](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L19) |
| `negV2` | `0xe2222d279d744050d28e00520010520000310f59` | 负风险现金费交易所 | [clob-client-v2 20,31](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L20) |
| `v3` | `0xe3333700ca9d93003f00f0f71f8515005f6c00aa` | PositionManager 交易所 | [clob-client-v2 21,32](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L21) |
| `manager` | `0x006f54f7f9a22e0000cc2ab60031000000ae9fef` | 新 ERC-1155 持仓管理器 | [polymarket-v2-external 34,69](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/README.md#L34) |
| `router` | `0x12121212006e4cd160d18e3f00711da5c3372600` | 路由与多步动作 | [polymarket-v2-external 38,73](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/README.md#L38) |
| `binaryModule` | `0x1000008dd9001b968442c1000017eae6e0da00ba` | 二元结果模块 | [polymarket-v2-external 42,77](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/README.md#L42) |
| `negRiskModule` | `0x200000900045e3b6259600682756002200028933` | 负风险模块 | [polymarket-v2-external 44,79](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/README.md#L44) |
| `comboModule` | `0x30000034706c7d8e12009dab006be20000c031a8` | 组合模块，专门规则待核 | [polymarket-v2-external 46,81](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/README.md#L46) |
| `autoRedeemer` | `0xa1200000d0002264c9a1698e001292d00e1b00af` | 代赎回器 | [polymarket-v2-external 40,75](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/README.md#L40) |
| `onramp` | `0x93070a847efef7f70739046a929d47a521f5b8ee` | 抵押物换入 | [ctf-exchange-v2 13,27](https://github.com/Polymarket/ctf-exchange-v2/blob/ccc0596074f4dfd62c944fbca4de252893b82b4b/README.md#L13) |
| `offramp` | `0x2957922eb93258b93368531d39facca3b4dc5854` | 抵押物换出 | [ctf-exchange-v2 14,28](https://github.com/Polymarket/ctf-exchange-v2/blob/ccc0596074f4dfd62c944fbca4de252893b82b4b/README.md#L14) |
| `permissionedRamp` | `0xebc2459ec962869ca4c0bd1e06368272732bcb08` | 受限换入 | [ctf-exchange-v2 15,29](https://github.com/Polymarket/ctf-exchange-v2/blob/ccc0596074f4dfd62c944fbca4de252893b82b4b/README.md#L15) |
| `currentCollateralAdapter` | `0xada100db00ca00073811820692005400218fce1f` | SDK 抵押适配器 | [py-sdk 96](https://github.com/Polymarket/py-sdk/blob/8d7f6a75524375a5fcbf08cea9d137c0d262021a/src/polymarket/environments.py#L96) |
| `currentNegCollateralAdapter` | `0xada2005600dec949baf300f4c6120000bdb6eaab` | SDK 负风险抵押适配器 | [py-sdk 97](https://github.com/Polymarket/py-sdk/blob/8d7f6a75524375a5fcbf08cea9d137c0d262021a/src/polymarket/environments.py#L97) |
| `feeModule` | `0xe3f18acc55091e2c48d883fc8c8413319d4ab7b0` | 返还模块 | [polymarket-subgraph 75](https://github.com/Polymarket/polymarket-subgraph/blob/7a92ba026a9466c07381e0d245a323ba23ee8701/networks.yaml#L75) |
| `negFeeModule` | `0xb768891e3130f6df18214ac804d4db76c2c37730` | 子图记录的负风险返还模块 | [polymarket-subgraph 79](https://github.com/Polymarket/polymarket-subgraph/blob/7a92ba026a9466c07381e0d245a323ba23ee8701/networks.yaml#L79) |
| `legacyNegFeeModule` | `0x78769d50be1763ed1ca0d5e878d93f05aabff29e` | 另一负风险费用模块 | [neg-risk-ctf-adapter 17](https://github.com/Polymarket/neg-risk-ctf-adapter/blob/f78b35b0863b4308a431ca307d06f49b2ea65e78/addresses.json#L17) |
| `adapter` | `0xd91e80cf2e7be2e162c6513ced06f1dd0da35296` | 负风险 CTF 适配器 | [clob-client-v2 15,26](https://github.com/Polymarket/clob-client-v2/blob/7e4d142c1bfb0b76704cf9b3b403761c07dcfae3/src/config.ts#L15) |
| `collateralAdapter` | `0xada100874d00e3331d00f2007a9c336a65009718` | 交易所文档旧抵押适配器 | [ctf-exchange-v2 16,30](https://github.com/Polymarket/ctf-exchange-v2/blob/ccc0596074f4dfd62c944fbca4de252893b82b4b/README.md#L16) |
| `negCollateralAdapter` | `0xada200001000ef00d07553cee7006808f895c6f1` | 交易所文档旧负风险抵押适配器 | [ctf-exchange-v2 17,31](https://github.com/Polymarket/ctf-exchange-v2/blob/ccc0596074f4dfd62c944fbca4de252893b82b4b/README.md#L17) |

[子图网络配置](https://github.com/Polymarket/polymarket-subgraph/blob/7a92ba026a9466c07381e0d245a323ba23ee8701/networks.yaml)可提示回溯起点。CTF 为 4,023,686，普通旧交易所 33,605,403，负风险旧交易所 50,505,492，适配器 50,505,403，USDC.e 为 5,013,591，两个费用模块为 75,253,526 和 75,253,721。索引开始高度不能证明部署、升级或停用时刻。交易所仓库与当前 SDK 的两组抵押适配器不同，费用模块也有差异。必须逐版本保留，不能用当前地址覆盖旧记录。

- 注册表每行有 kind、address、start、through、decimals、evidence。区间两端含在内。先按持有人过滤所有合约，避免当前白名单遮蔽历史或未知代币。链号必须为 137，登记区间须有指定高度代码，现金另查精度。验证部署和区间仍要核对创建回执、实现合约、升级事件、两端代码及手工复核材料。一个高度非空字节码不能证明整个区间的行为。合约重叠、代币发行方冲突、未覆盖的持有人日志均停止准入。
- [解码器](../../src/features/reconciliation/polygon.ts)保留发送方、接收方、合约、日志序号及批内位置。区分 v1、v2 和 v3 的订单事件及收费资产。v2 与 v3 可共享事件签名，需同时核对合约和仓位账本。持有人自己的订单与对手方订单、OrdersMatched、FeeCharged 和 Transfer 不重复计费。旧版以份额扣费的成交不能由现金费用模板自动生成。
- [ConditionalTokens](https://github.com/Polymarket/conditional-tokens-contracts/blob/a927b5a52cf9ace712bf1b5fe1d92bf76399e692/contracts/ConditionalTokens.sol)用条件和结果序号读取 payoutNumerators、payoutDenominator。旧代币编号不能靠切字节推导结果。另用原始 tokens 响应核对发行模块、代币、条件、结果与活动，需人工复核抵押物与集合关系。缺证明不入账为确定赔付。
- [结构化 ID](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/src/libraries/Ids.sol)的条件占 31 字节，事件占 29 字节。对已识别二元和负风险模块以历史 getResult 核对百万分率，不能拿展示用的 32 字节条件标识直接代入。核对 [NegRiskModule](https://github.com/Polymarket/polymarket-v2-external/blob/741f8bbe88c3f29a1c55d1248a3dd411f622f111/src/modules/NegRiskModule.sol) 的兄弟结果、No 份额、隐含 Other、预留与新增问题。只在证据证明穷尽时强制价格和等于一。组合、方向性、特殊退款与分段转换存在路由差异。解出动作标签不代表经济归属已证，缺失版本关系时留待复核。
- PolygonScan 的三份有限摘录仅供 ABI 与等式回放，见[样本报告](samples.md)。独立索引以 Blockscout 的代币转移为核对对象。分页未耗尽、金额或交易不一致都不可认证。收款方、付款方、控制关系和历史买入成本仍需各自证据。

## 存储字典

| 数据层 | 稳定标识和单位 | 保留字段 |
| --- | --- | --- |
| 原始响应 | SHA-256 绑定来源、主机、请求、UTC 秒、状态码和原始字节摘要 | 原始 BLOB、请求及采集时间。错误、重试和新抓取均留痕。URL 仅含固定公开主机和查询 |
| 区块与交易 | chainId、height、hash、tx、transactionIndex、logIndex、subIndex | parent、at、canonical、回执引用、活动合约及 ABI 版本。高度或块哈希单独均不足以表示完整事件 |
| 持仓与成本 | 发行方和十进制 token 字符串，按持有人单独建账 | quantity、cost、acquiredAt、分摊前后成本、证据及移动平均总成本。不同发行方同编号拒绝直接合并 |
| 快照与估值 | 钱包、period、起止秒、块号、块哈希、核算版本、材料摘要 | 两端现金、仓位、其他资产、负债、赔付比、报价、上下界、成本与未核对项 |
| 金额与价格 | 每美元、份额、单位价格均为 1,000,000 原子单位，传整数文本 | 有符号变化和非负余额分开校验。链上 uint256 保留十进制字符串。时间、序号用安全整数 |
| 审查与投影 | assessment、stream、generation、digest | 原始发现与人工依据在离线库。线上仅公开核算摘要、信号、排序索引和过期时间，绝不公开用户持仓或凭据 |

完整输入结构见 [Audit、Entry、Mark 与 Snapshot](../../src/features/reconciliation/model.ts)及 [Bundle](../../scripts/reconciliation/review.ts)。可选值或未验证数据缺失时保留原因，避免把空值与零混为一谈。
