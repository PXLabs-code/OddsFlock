# 公开数据恢复和逐期核对

本轮[线上观察与事故凭证](../incidents/2026-12-29-public-cache.md)仍然显示缺口。工具只能在允许访问[公开站](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/)的环境工作。没有站点管理凭据、任意主机选项、通用代理、数据库写入脚本或周期调度。使用受信环境的 Node.js 22.13 或以上版本，保持 TLS 验证开启。

## 一次只选一个模式

在项目根目录使用现有依赖运行。单文件交付版则将命令开头的 `node --import tsx scripts/restore-public-boards.ts` 替换为 `node oddsflock-recovery.mjs`。先按发布记录核实当前版本。本工具只内置 Sites 42 的[固定指纹](../../scripts/public-acceptance/sites42.ts)，版本变化需独立核对。下载响应不可用来替换验收基准。

| 命令 | 范围 | 判断 |
| --- | --- | --- |
| `node --import tsx scripts/restore-public-boards.ts` | 访客预检，仅读缓存 | 首页、安全策略、7 份 JS、2 份 CSS、旧链接、4 个退役入口、预取和独立榜，共 17 次匿名 GET |
| `node --import tsx scripts/restore-public-boards.ts --refresh` | 预检、八期参考榜、再次预检 | 普通公开 GET 可触发站点自己的缓存更新。脚本不请求成交详情，Worker 核算收益率时可能读取上游公开买入记录 |
| `node --import tsx scripts/restore-public-boards.ts --archive` | 预检并按固定指纹取一次事故月榜旧快照 | 服务端标记必须为 archived，校验完整榜、快照指纹、时点及第一行，不回退到当前月榜 |
| `node --import tsx scripts/restore-public-boards.ts --preview` | 预检并按事故地址和截止秒取一次 30 天交易预览 | 可能唤起公开详情查询。至多 500 条，不跟游标、不读余额或账户。即使比对符合，仍为补采，退出 2 |

所有模式都会先执行[访客检查](public-acceptance.md)。不得绕过拒绝、跳转、脚本或摘要异常。首页或任意安全检查失败时停止，不读八期详情。预检允许缺失、过时或空榜以支持冷启动，要求完整返回四个合法的独立状态。没有真实钱包、签名、邮件或订单操作。检查输出不会写出原始正文、用户名称、钱包地址、交易哈希、游标或请求头。

## 怎样读结果

命令输出经过脱敏。仓库中的事故证据摘录另行保留公开目标地址、条件与交易标识，供复核。收到 `THROTTLED` 时须等待。它可能表示 HTTP 429，也可能是普通失败后的 `Retry-After`，单独这个状态不能证明上游限流。202 只有与 `X-Cache-Status: refreshing` 同时出现才视作待处理。

- 退出 0 只覆盖所选检查。默认模式沿用原访客检查，要求独立榜完整。`--refresh` 退出 0 要求八期参考榜在逐期读取和复查时均有效且指纹一致，独立数字仍须看 `after.projections` 及 `after.gaps`。归档模式的 0 只证明历史展示与固定快照相符。退出 1 表示完整性、参数或协议错误，退出 2 表示证据不足。任何结果均保持 `eligibleToRelease=false`、`walletLogin=BLOCKED`。
- `ready` 计数通过逐期完整性与复查的参考榜。`newer` 只计能与预检比较且采集时间确实后移的榜。第一次看到八期可用时，完全可能是 `ready=8, newer=0`。没有证据表明某次更新时间是由本次请求独自触发。
- `before.boards`、`boards[].direct`、`after.boards` 保存三阶段的已验证元数据。每个周期含来源、时点、截止、指纹、样本和两项排名行数。旧版预取即使返回 `stale=false`，若收益率少于 100 行且仍有“尚未核验”的候选，也按延迟处理。已达目标时仍可能有候选未扫描。
- `FIRST_OBSERVED` 表示预检没有对照，`UPDATED` 表示采集时间后移，`UNCHANGED` 表示指纹未变，`SAME_TIME_NEW_DIGEST` 表示相同采集时间出现另一版内容，可能是分批核验。后两者不证明取得新一小时的数据。
- `MISMATCH` 表示复查取得另一版指纹，可能出现并发更新。时间倒退记 `REGRESSED` 并失败。缺失、过期、限流、请求未完成或缺少复查都不能计入就绪。异常拒绝后停止派发新请求，未发请求的期次标为 `STOPPED`。单次时限与最大次数见[预热说明](warmup.md)。若有定时运行正在进行，避免再跑一轮。

## 两项有时限的事故核查

1. 截止点为 2026-12-28 12:08:44 UTC。Sites 42 仅受理最近两天内的截止点，理论最晚 2026-12-30 12:08:44 UTC，实际以服务器时间和上游可用性为准。`--preview` 校验窗口、顺序、数量、价格、金额与标识的关系。对前两条完整记录的标识、条件、金额与来源金额，以及第三条的标识和条件计算摘要。与[摘录](evidence/public-cache-20261229.json)一致且无重号才返回 `MATCH`。重复或观察序号不清记为 `AMBIGUOUS`。前缀不同记为 `DIFFERENT`，逆序或越界直接拒绝。首两行的市场路径或结果标签发生变化，或新读到的第三行结果与[编号规则](position-ids.md)不符时记 `LABEL_CONFLICT`，不输出该行金额。不把后来的 `newThirdReportedMicro` 写回旧记录，未报告金额保留 null。
2. 首条月榜存档的 `expires` 为 2027-01-04 12:08:44 UTC。过期前也可能无法取得。`--archive` 只请求指纹 `b5959ad5c144f7747c8f3e3a6b25df9271ed8b2d5627b39fcbcb9f344e42f016`。摘要或目标行错误即拒绝，采集时间与假设不同记 `CAPTURE_TIME_DIFFERENT`。服务端返回 404 记 `MISSING`。已过期不再请求该档。
3. 两者都是站内派生数据。继续核算须取得[双向成交原页](capture.md)、[链上边界与现金](incident-cash.md)、库存、转移、费用和[事故原件](xtx.md)。不将这两种输出装入原件目录，不根据局部成交推算全月利润。

## 离线复核

```sh
node --import tsx scripts/replay-public-cache.ts
node --import tsx --test tests/unit/public-acceptance.test.ts tests/unit/public-observations.test.ts
node --import tsx tests/audit/public-acceptance.mjs --isolated
```

第一条只读取仓库中的公开证据摘录和[代币编号核对记录](evidence/position-ids-20261229.json)。固定文件摘要，核对采样、逐期时间上界、月榜摘录、归档有效期、旧版缓存键、交易顺序、记录对应和微美元算术。一致仍返回 2，表示只有局部证据。损坏或错配返回 1。最后一条仅在本地已自行构建或核对的 Worker、发布清单及配套 VPS 代码存在时执行，使用临时内存 SQLite、虚拟时钟和合成上游。测试中没有生产读写。
