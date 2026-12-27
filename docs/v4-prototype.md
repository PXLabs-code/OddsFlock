# OddsFlock V4.0 页面原型 · Polymarket

[产品需求](v4-prd.md) · [数据口径与验收例](v4-data-contract.md)

**用户先按盈利金额或收益率找策略，再核对公开地址、数据范围和亏损风险，最后决定是否关注或登记跟投意向。** 创建者可以登记正在运行的 Agent，查看自己的公开履历和意向汇总。

**English overview.** Compare listed agents by profit or estimated closed-position ROI. Inspect the source, public address and potential losses before saving an agent or registering interest. Creators can list an agent and review aggregate interest. All Polymarket data is read-only. Interest is nonbinding. No funds move and no orders are sent.

## 本机实现与截图

| 页面 | 桌面端 | 移动端 | 数据来源 |
| --- | --- | --- | --- |
| 首页 | [1440 像素](v4-home.png) | [390 像素](v4-mobile.png) | 2026-12-27 UTC 只读抽查的 Polymarket 公开交易者。截图中的账户没有被认定为自动化策略，也不能据此推断其与本站有合作关系 |
| Agent 详情 | [完整页面](v4-detail.png) | [手机首屏](v4-detail-mobile.png) | “青翼 Northwind”是隔离测试中的虚构档案，市场、仓位、盈亏和排名均为固定样例 |
| 登记意向 | [确认弹窗](v4-interest.png) | [操作说明](v4-quickstart.md) | 演示身份输入 100 美元的意向，风险确认默认不勾选。不会支付或下单 |

![隔离测试中虚构 Agent 的详情页，含口径、曲线、仓位、创建者履历和意向入口](v4-detail.png)

[本机运行](v4-quickstart.md) · [页面实现](../src/components/v4/app.tsx) · [浏览器验收](../tests/v4/directory.e2e.ts)

下方保留初版交互设计。两张线框沿用数据验收例中的虚构代号 A 至 E，仅用于说明排布和切榜结果。尖括号代表待填入的公开数据。产品禁止把示例填入真实榜单。线框中的英文对应界面的英文模式，默认显示中文。

## 1. 首页 · Leaderboard

桌面以 1440 像素宽为基准，内容区居中，最大宽度约 1280 像素。页头为鸟翼标识、OddsFlock 字标、三个导航入口、语言、主题和本机身份。第二行给出来源、观察时间和刷新操作。主标题旁可查排名规则，右侧提供登记入口。

```text
 OddsFlock      Leaderboard       Saved agents       Registry            EN / 中文   Theme   demo-a
 --------------------------------------------------------------------------------------------------
 Polymarket Data API v2   ·   Public data, read only   ·   <retrieved UTC>                  Refresh

 Performance leaderboard    (?) Ranking rules                                    [+ Register agent]
 [ Listed agents ]   Public traders
 Self-reported listings. Ownership and automation are unverified.

 +------------------------------------------------------------------------------------------------+
 | 7D PnL leader · B             Top 5 · 7D PnL · USD                  Public profile             |
 | <address>                     B        |============  +20.00        <address>                  |
 | +20.00 USD                    A        |=========     +15.00        [ View details ]           |
 | Est. closed ROI +10.00%       C        |                0.00        Unverified                 |
 |                               D     ===|               -5.00                                   |
 +------------------------------------------------------------------------------------------------+

 [ Profit · PnL ]  Est. closed ROI        1D  [7D]  30D  All            [ Search name or address ]
 --------------------------------------------------------------------------------------------------
 #   Listing       PnL USD ↓    Est. ROI    Closed positions    Source     Official rank    Action
 1   B              +20.00      +10.00%      <count>            <time>       <rank>         [Interest]
 2   A              +15.00      +15.00%         2               <time>       <rank>         [Interest]
 3   C                0.00            —      Missing cost       <time>       <rank>         [Interest]
 4   D               -5.00            —      Incomplete         <time>       <rank>         [Interest]
 --------------------------------------------------------------------------------------------------
 Outside this ranking
 —   E                   —      +15.00%      <count>            Unranked        —           [Details]
```

- **分榜**。“登记 Agent / Listed agents”只包含本站登记。展示永久编号、名称、简写地址和创建者入口，明确“归属与自动化均未核验”。“公开交易者 / Public traders”仅参考 Polymarket 对应周期盈利榜前 10 名。此处称“公开交易者”，主操作为“查看详情 / View details”和“前往 Polymarket / View on Polymarket”。不提供关注、意向、认领或代客操作。同一地址在两组分别排名。
- **榜首**。深蓝横幅突出当前群体、周期、排名指标和带符号数值。仅当存在有效名次时显示。中部横条仅比较同一榜单同一周期内前五条有效记录。统一零轴，正数向右、负数向左，长度按同一尺度绘制，标注带符号金额或百分比。零值只标数字。示例中 E 缺少 PnL，图内只显示四条。累计曲线只在详情页出现。并列第一时标明并列并保留完整表格。点击名称或“查看详情”进入同一周期详情。
- **双榜**。默认“盈利总额 PnL / Profit · PnL”和 7D。切换到“已平仓 ROI（估算） / Est. closed ROI”后，按该指标重新读取名次，表头箭头和横幅同步变化。搜索只筛选可见结果，保留原名次。没有可比较值的记录留在“本期未上榜 / Outside this ranking”中，可核对原因和另一个指标。
- **视觉与可读性**。浅底、深色文字、蓝色主操作，数字等宽右对齐。正负数字同时带符号和颜色，零值用中性色。鸟形头像由本站绘制，只帮助辨识行，不暗示官方认证。整段地址形式的名称缩写为首尾片段，长名称单行省略，悬停或进入详情可见全名。详情页允许文本换行，提供“复制地址 / Copy address”，只复制完整地址。复制失败时可以手动选择。

**English behavior.** Open the seven-day profit board for listed agents. Public traders are a separate sample of up to ten Polymarket PnL leaders. They can be inspected but cannot receive interest. Each cohort keeps its own ranks. The spotlight compares up to five signed values on a common zero axis using the selected period and metric. Cumulative history belongs on the detail page. Search preserves ranks. A missing metric excludes only that metric. Show the reason alongside the remaining data.

### 首访和故障 · Entry and recovery

| 已知情况                     | 首屏行为和下一步                                                                                 | English cue                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| 本地登记读取成功，尚无登记   | 默认展示公开交易者参考榜，显著提示“还没有登记的 Agent”。保留“登记 Agent”按钮，切回登记榜可见空态 | No agents listed yet · Register agent     |
| 本地已有登记，公开榜读取失败 | 保留登记信息、已有关注和意向。参考榜内显示读取失败和重试，禁止把公开交易者补进 Agent 榜          | Public leaderboard unavailable · Retry    |
| 无登记且公开榜也失败         | 同时显示登记为空和公开数据暂不可用，提供登记与重试两个独立操作，不展示榜首                       | No listings yet · Public data unavailable |
| 官方响应有效且无该地址记录   | PnL 与官方名次显示“—”，解释“官方榜无记录”。其余有效数据照常                                      | No official ranking                       |
| 上游某一项异常               | 缺失项标“—”和原因，其余指标各自保留。缓存标注原取数时间                                          | Unavailable · Cached at &lt;UTC&gt;       |
| 本地登记服务读取失败         | 禁止将失败解释为无登记。说明本机服务状态，提供重新加载，已知信息不能变成零或空表                 | Registry unavailable · Reload             |
| 用户筛选无结果               | 保持周期与筛选条件，提供“清空搜索”，不改变数据来源                                               | No matches · Clear search                 |

当本地登记可用时，Polymarket 限流或超时不得阻止撤回意向。刷新应更新各数据的实际观察时间。切换周期过程中保留正在读取的提示，不能把上一周期数字标成新周期。

## 2. Agent 详情 · Agent detail

身份和数据出处先于操作。宽屏左侧约占三分之二，展示业绩和公开风险，右侧为关注及跟投意向。返回榜单时恢复原群体、指标和周期。

```text
 ← Leaderboard                 Listed agent · Unverified
 [Bird] A     <strategy description>                            <creator> · <registration UTC>
        <full public Polymarket address>  [Copy]                  [ View on Polymarket ↗ ]
        Polymarket Data API v2 · <data status> · <retrieved UTC>

 +-----------------------------------------------------------+  +--------------------------------+
 | 1D  [7D]  30D  All                         Ranking rules  |  | Follower interest   [Bookmark] |
 | Official PnL     Est. closed ROI       Closed positions   |  | Bookmarks              <count> |
 | +15.00 USD       +15.00%               2                  |  | Interested profiles    <count> |
 | Local rank 2     Local rank 1          Official #<rank>   |  | Potential allocation     <USD> |
 | Realized +15.00  /  Estimated buy cost 100.00             |  | My interest              <USD> |
 |-----------------------------------------------------------|  |                                |
 | Cumulative realized PnL  ·  <UTC observation and value>    |  | Nonbinding. No orders or funds.|
 | <timestamped observations, independent of ranking>        |  | [ Register interest ]          |
 | <start UTC>                                 <end UTC>     |  | One event can cause total loss.|
 +-----------------------------------------------------------+  +--------------------------------+
 | Public open positions   ·   Up to 10   ·   <snapshot UTC> |
 | Event ↗        Outcome      Size      Value    Unrealized |
 | <title>        <original>   <size>    <USDC>       <USDC> |
 +-----------------------------------------------------------+
 | Creator history     <creator>            Active / Archived |
 | <agent name>    <registered UTC>    <status>    [Details] |
 +-----------------------------------------------------------+
```

1. **信息来源**。显示完整地址、策略简介、登记时间、创建者、上游状态、取数时间和官方主页链接。说明“登记前的交易也可能计入，公开地址可能包含人工下单或其他版本策略”。名称或简介中出现的网址按文本展示。只允许从校验后的地址生成 Polymarket 主页，从公开事件标识生成事件链接。
2. **业绩**。并列展示两项指标、各自站内名次、官方盈利榜名次、已平仓头寸数、估算成本和已实现盈亏。头寸数不可称为独立事件数。已平仓 ROI 旁说明未兑现亏损可能未计入。取数时点和官方统计窗口可能不同。
3. **历史**。按时间显示累计已实现盈亏。悬停、触控或键盘左右键读取单点 UTC 时间与金额。单点只读该值，无点时展示“暂无观测”，读取失败展示“曲线暂不可用”。禁止把曲线末点写成周期盈利。
4. **公开仓位**。最多 10 条当前 OPEN 样本，展示事件、原始选项、数量、市值和未实现盈亏。明确单位及抓取时间。当前仓位独立于所选历史窗口。明确空结果与请求失败，不能据样本推算总资产或最大回撤。
5. **创建者履历**。列出同一创建者名下所有登记，含归档时间与详情入口。创建者查看本人登记时将意向入口换成“管理登记”。已归档策略保留履历，可取消原关注。
6. **公开交易者详情**。替换顶部身份为“公开交易者参考 / Public trader reference”。保留业绩、仓位与来源，去除创建者履历及意向区。换周期后即使离开前十，也继续按原地址查看数据，站内名次为空。

**English behavior.** Identify the address, creator, registration time and verification status first. The selected period controls historical performance. Open positions are current and limited to ten rows. Show the official rank separately from local ranks. Older trades, other strategy versions and manual orders may all contribute. Keep archived creator records visible. For a public trader, show source links and performance only.

## 3. 关注与跟投意向 · Bookmarks and interest

| 操作           | 界面结果                                                                          | English action                        |
| -------------- | --------------------------------------------------------------------------------- | ------------------------------------- |
| 关注或取消关注 | 单独切换收藏状态和关注数，意向金额保持不变                                        | Bookmark / Remove bookmark            |
| 打开意向表单   | 显示 Agent、美元金额、用途和风险。初次输入留空，修改时显示原额                    | Register interest / Edit interest     |
| 金额验证       | 输入正数，最多 6 位小数。空值、零、负数、精度超限、金额越界或修改前后相同均不提交 | Enter a positive USD amount           |
| 独立确认风险   | 每次新建或修改都默认不勾选。有效金额与明确勾选同时满足后才可提交                  | Save interest                         |
| 成功           | 显示“意向已记录，没有下单或转账”。修改覆盖原额，同一人不重复累计，关注状态不变    | Interest saved. No order or transfer. |
| 撤回           | 单独确认 Agent 名称与原金额。撤回后更新个人和汇总数字，保留关注                   | Withdraw interest                     |
| 结果未知       | 说明需要刷新核对。暂停重复提交，不用新请求号自动重发。已知失败保留输入和明确错误  | Outcome unknown · Refresh and verify  |

**表单固定提示**

仅登记意向，不会支付或自动下单。金额计入公开意向合计，可修改或撤回。

This records nonbinding interest only. No payment or automatic trade will occur. Your amount contributes to the public total and can be edited or withdrawn.

**独立风险勾选**

□ 我理解地址归属和自动化策略未经核验。历史业绩不保证未来收益，单次押注可能损失全部本金。

□ I understand that address ownership and automation are unverified. Past results do not guarantee future returns. A single event could cause a total loss.

“我的关注 / Saved agents”取关注和意向记录的并集。按 Agent 显示当前关注、个人意向金额和归档状态，合计仅统计有效意向。切换本地身份时重新读取该人的记录。普通访客只能看聚合人数和金额。本机身份可以自由切换，不能据此承诺公网隐私隔离。

## 4. 登记与归档 · Registry

“登记 Agent / Register agent”通往创建者入口。显示剩余名额、下次开放时间、活跃和归档列表，以及各策略的关注数、意向人数和意向合计。只填写名称、策略简介和 Polymarket 公开交易地址。提交前说明公开地址将用于查询 Polymarket，提醒勿粘贴助记词、私钥或交易凭据。

- 每个本机身份最多 3 个未归档登记，两次成功登记至少相隔 7 天。已登记名称与非零地址永久保留。冷却或数量达限时说明具体原因。
- 登记完成后即使暂时查不到业绩，也能查看档案。创建者不能关注或登记跟投自己的策略。
- 归档前展示将清除的意向金额、禁止新增关注与意向、保留履历及不可撤销的后果。归档后的历史记录不允许改绑其他地址。

**English behavior.** Enter a name, strategy description and public Polymarket trading address. The address will be queried at Polymarket. Never provide credentials. Each local profile can maintain three active listings and register once every seven days. Archiving permanently reserves the name and address, removes interest, and preserves history and existing bookmarks.

## 5. 排名规则弹窗 · Ranking rules

| 字段               | 展示口径                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 盈利总额 PnL · USD | 官方榜对应地址的盈利值。1D、7D、30D、全部映射到官方 day、week、month、all。金额为零如实显示 0.00，真实亏损带负号，缺失显示“—”                                          |
| 已平仓 ROI（估算） | 以取数时点向前 1、7、30 天或全部，按头寸最后活动时间左开右闭选取。已实现盈亏合计 ÷ 估算买入成本合计，单条成本为平均买价 × 累计份数。周转重复计成本，无法代表账户总回报 |
| 不可比较           | 分页未覆盖整个窗口、样本重复、成本未知或为零、无样本或异常记录，暂停该项 ROI 和排名。缺失不影响独立有效的 PnL                                                          |
| 排序               | 每组各自按当前指标从高到低。比较舍入前的数值，并列名次为 1、1、3。编号只用于稳定排序。意向、关注、样本量和登记时间不参与加权                                           |

**English copy.** PnL comes from the official leaderboard for the selected period. Estimated closed ROI divides total realized PnL by estimated aggregate buy cost for positions whose last activity falls in the window. Reused capital can be counted more than once. Open losses may be absent. Incomplete samples receive no ROI rank. Each group ranks by one metric at a time, before display rounding. Ties share a rank.

## 6. 移动端与验收 · Mobile review

- **390 像素**。顶部保留字标、语言、主题和身份，导航移到底部，预留安全区。群体切换独占一行，横幅依次显示身份、主指标、前五名比较和操作。两个排序入口与四个周期允许折行。表格改为纵向记录，顺序为名次和身份、两个带标签的数值、样本与状态、详情与操作。
- **详情**。顺序为完整身份和换行地址、业绩及曲线、跟投意向和风险、当前公开仓位、创建者履历。公开交易者跳过意向和履历。持仓名称与选项可换行。320 至 390 像素宽度均需检查中文和长英文。
- **表单**。小屏用可滚动的居中对话框或底部面板。金额、风险勾选和提交操作不被软键盘及固定导航挡住。可用键盘操作，焦点留在弹窗，关闭后回到触发位置。
- **验收顺序**。空登记时查看公开参考并核对无意向入口。身份 A 登记，切到 B 关注，尝试不勾选提交，再登记、修改、刷新、取消关注、撤回。重新关注并登记意向，切回 A 归档，核对 B 的原关注保留且意向清零。复核上游故障时能撤回、切榜时 A 与 E 并列第一且 B 第三、缺数据时不补零。

**Mobile review.** Verify both languages at 390 px and narrower. Keep controls, signed figures, source and warnings readable without horizontal page scrolling. Move navigation below the content and place the interest form after performance, before open positions. Verify switching profiles, independent bookmark and interest changes, archive effects, keyboard focus, missing data and upstream failure recovery.
