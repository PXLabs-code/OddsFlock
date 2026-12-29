# OddsFlock 上线前专项审查

基线提交 `b5e256a` 的问题见[原审查报告](../../docs/incidents/2026-12-28-prelaunch-review.md)和[基线记录](../../docs/evidence/2026-12-28-regression.json)。本目录已随候选代码更新。修复范围和复测结果另见[修复验收报告](../../docs/incidents/2026-12-28-prelaunch-fixes.md)。

## 离线复现

在仓库根目录运行。首次构建镜像需要取得锁定的依赖与浏览器，测试容器禁用外部网络。镜像内构建，使用无效测试域名、临时数据库、合成身份、模拟投递和合成行情。宿主机无需安装依赖。

```powershell
docker compose run --rm --build check
docker compose run --rm --build qa
docker compose run --rm --build qa node tests/audit/run.mjs --isolated
```

第三条先重新构建 Worker，再运行 `*.audit.mjs`，启用两个合成账户的跨库核对，并额外运行跨轮拆单、进程中断和历史读取量对照。检查退出码、断言总数和跳过项。安装、构建或超时失败不能作为业务结论。脚本不会运行真实计时长测、访问公开接口或使用生产数据。下列是基础专项。

| 文件                                                             | 核查范围                                                                       |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [rankings](rankings.audit.mjs)、[windows](windows.audit.mjs)     | 排名、并列、FIFO 分摊、同一截止时间、过期回退、独立上游                        |
| [ledger](ledger.audit.mjs)、[trading](trading.audit.mjs)         | 独立整数账本、缺页重试、延迟成交、结算、深度、比例和上限                       |
| [accounts](accounts.audit.mjs)、[d1](d1.audit.mjs)               | OTP、投递失败、额度、双用户、版本冲突、事务、读取一致性、workerd               |
| [browser](browser.audit.mjs)                                     | 回环 HTTPS 和静态产物，三浏览器首访、回访、切号、平仓，Chromium 跨标签、收藏与榜单过期 |
| [operations](operations.audit.mjs)、[backlog](backlog.audit.mjs) | 调度、租约、预热、容量、SQLite 恢复、模拟时间下的 30 天轮转及 72 小时对照      |
| [preheating](preheating.audit.mjs) | 八个周期的公平轮转、来源冷却、限流与新鲜度、拒绝错误排名 |
| [public-compression](public-compression.audit.mjs) | VPS 协商、缓存校验、撤销后重读、私有请求排除及内容一致性 |

本轮另有[双库恢复演练](../../docs/reconciliation/restore.md)、[投影中断与补偿](../../docs/reconciliation/dispatch.md)和[正式站核查的隔离回放](../../docs/reconciliation/public-acceptance.md)。各自的命令和覆盖范围见对应文档。自动测试使用本地夹具，不会触发外部预热、账户操作或生产恢复。

### 公开榜的压缩和首屏时间

在已完成 `npm run build:worker` 的隔离 QA 容器中运行。首条按浏览器默认协商读取，第二条只对比两种编码，均使用模拟数据和回环 HTTP。

```sh
node --import tsx tests/audit/verification-performance.mjs --isolated
node --import tsx tests/audit/verification-performance.mjs --isolated --paired
```

两种模式都核对原文、解压内容、浏览器实际响应编码及该接口的正文大小。配对模式使用相同的 VPS 进程及四周期样本。每档网络各 20 对，每次新建浏览器上下文，交替切换两组的先后次序。两个回环代理只从浏览器明确支持的编码中各选一种转发给同一服务。通过 Chromium CDP 模拟 30 ms、30 Mbps 或 150 ms、1.5 Mbps 的网络。首屏从导航开始计至首条核算记录和核算标志出现后的第二个动画帧，包含静态资源、请求和渲染。`firstGzipMinusBr` 为每对耗时相减后再取分位数，正值表示该对 Brotli 耗时较短。服务器进程和压缩结果可复用。测试结果不能代表新进程首次压缩、移动真机或线上 CDN。

补充专项包括[买入金额与快照](purchases.audit.mjs)、[四周期全部候选](sample.audit.mjs)、[部分结果与恢复](partial.audit.mjs)、[乱序先后与持仓](out-of-order.audit.mjs)、[中断续读](recovery.audit.mjs)、[本机记录保护](saved.audit.mjs)、[只读账本复算](reconciliation.audit.mjs)和[发布包一致性](packaging.audit.mjs)。

`fixtures.mjs` 只构造合成数据。浏览器的临时证书与模拟会话限回环服务，证书例外只存在于临时浏览器上下文。无真实钱包、生产邮件、真实用户库或线上时钟调用。S7 在断网容器中拦截预热脚本的所有请求。用例彼此隔离运行，不合并为单进程。

## 仅复跑前三项

只跑账户、榜单、交易与浏览器专项时，在断网 QA 容器中执行以下命令。跨库迁移在 D1 用例内断言，不额外加计例数。

```powershell
docker compose run --rm --build qa sh -c "npm run build:worker && ODDSFLOCK_TEST_TRANSFER=1 node --import tsx --test --test-timeout=240000 tests/audit/accounts.audit.mjs tests/audit/d1.audit.mjs tests/audit/browser.audit.mjs tests/audit/rankings.audit.mjs tests/audit/windows.audit.mjs tests/audit/trading.audit.mjs tests/audit/ledger.audit.mjs tests/audit/purchases.audit.mjs tests/audit/reconciliation.audit.mjs tests/audit/recovery.audit.mjs tests/audit/sample.audit.mjs tests/audit/partial.audit.mjs tests/audit/out-of-order.audit.mjs tests/audit/saved.audit.mjs"
```

## 跨轮拆单对照

独立于上述专项用例。测试使用含两个不同成交标识的相同合成行情、固定的可成交价和充足深度，改变两笔的成交间隔及后台扫描频率。每个组合启用独立内存数据库并运行真实 `tick`，检查账户版本、同步点、费用前的持仓成本、份额、现金和流水。输出 `CADENCE` 的 `intervals` 是行，0 表示两笔一次处理，其他值为扫描周期（秒）。`gaps` 是列，代表成交间隔（秒）。`expected` 与 `actual` 均为模拟美元。基线有 64 组违反 90 秒拆单规则。复测要求 180 组全部匹配。组合为定向边界样本，不能推算实际用户受影响比例。

```powershell
docker compose run --rm --build qa sh -c "npm run build:worker && node --import tsx tests/audit/scan-cadence.mjs --isolated"
```

## 账户迁移与找回

在本地 workerd 的双用户用例内启用 [account-transfer](account-transfer.mjs)。同一批读取合成 D1 表，验证[迁移规程](../../docs/vps.md)中的导入语句摘要，再在一次性 SQLite 文件中执行三表迁移。核对原邮箱重新验证、旧会话失效、持仓与收藏、历史编号延续、写入后重开及双用户隔离。测试仅使用 QA 来源和模拟邮件。文档中相关 SQL 发生变化后须先审查新语句，禁止执行未核对的文档内容。

```powershell
docker compose run --rm --build qa sh -c "npm run build:worker && ODDSFLOCK_TEST_TRANSFER=1 node --import tsx --test tests/audit/d1.audit.mjs"
```

## 临时库写入中断与重试

`cutpoints.mjs` 依次在领取任务后、账户更新后、追加流水后和完整事务提交后，让各自的临时测试子进程直接退出。父进程重开同一个 WAL 数据库，在虚拟第 89 秒、90 秒和 1 小时再次运行同一 Worker。检查旧收藏、账本、流水、故障计数、租约和数据库完整性。只模拟进程退出，不模拟断电、磁盘损坏或线上 D1 恢复。

```powershell
docker compose run --rm --build qa sh -c "npm run build:worker && node --import tsx tests/audit/cutpoints.mjs --isolated"
```

## VPS 实际计时长测

按要求留待后续验收，默认回归不包含此项。该脚本启动隔离的 VPS 进程并使用应用自带的实际计时器。参数为分钟数，先用 1 做冒烟测试。基线曾计划运行 1350 分钟，中途已停止。测试只允许绑定无效测试来源的 QA 构建，外部访问均被拦截。100 个合成账户、SQLite WAL、模拟行情。按已处理到的时间点计算应有成交数，核对余额、持仓、流水、租约和完整性。输出每小时汇总，退出后临时数据库自动清理。

```powershell
docker compose run --rm --build qa sh -c "npm run build:worker && node --import tsx tests/audit/vps-soak.mjs --minutes 1"
```

## 构建一致性

同一个临时 QA 容器连续构建两次，比较收据中除 Worker 外的文件摘要、两份 Worker 和导出文件。仅在诊断副本上对比替换构建标识之后的差异。原始构建和摘要校验保持不变，不能用归一化结果签核发布。

```powershell
docker compose run --rm --build qa node tests/audit/build-identity.mjs --isolated
docker compose run --rm --build qa node tests/audit/build-identity.mjs --isolated --archive
```

第二条额外使用保留的示例域名和合成项目号，比较两次生成的 `site.tar` 原始字节摘要。归档内部的临时副本使用固定时间与文件权限。两个测试来源的构建标识各自独立。测试不会上传、替换任何线上归档或变更域名。

## 账户历史读取成本

以下诊断在内存 SQLite 中生成 50 个批次，每批分别为 3、20、100、500 行。它调用实际 Worker 并核对每组只返回 150 行。每组预热 4 次，记录其后 30 次从构造请求到读取响应体的延迟和字节数。结果依赖机器、缓存和数据库，不能作为生产服务等级承诺。

```powershell
docker compose run --rm --build qa sh -c "npm run build:worker && node --import tsx tests/audit/state-cost.mjs --isolated"
```

## 新口径的公开抽样

以下命令仅适用于允许匿名联网的 Node 24 环境。钱包抽样调用候选代码的公开买入和盈亏逻辑，按 500 条正反向核对，再独立用 397 条正向分页、十进制整数和另写的名次计算对照。同一份原始 PnL 端点用于独立计算，无法验证上游聚合之前的账目。默认每个周期最多核验 4 个入榜地址。5,000 笔、超页和微美元名次边界另有离线测试。`--live --complete day week month all` 可扩大到全部候选。请求串行限速，遇到 HTTP 429 时停止。使用较宽松的单地址总时间以容纳节流，无法推断线上延迟和容量。`agent-board` 比较四个周期同版 Olas 与候选快照，`agent-settlements` 另读公开索引。

```powershell
node --use-system-ca tests/audit/buy-replay.mjs --live day week
node --use-system-ca tests/audit/buy-replay.mjs --live month all
node --use-system-ca tests/audit/agent-board.mjs --live
node --use-system-ca tests/audit/agent-settlements.mjs --live --fees
```

## 基线公开源人工抽样

以下脚本不在默认测试链中。Node 24 下需明确传入 `--live`，使用匿名 GET。`agent-settlements` 另以 POST 发送公开索引只读 GraphQL 查询。调试站的公开榜单读取可能触发正常缓存刷新。不要在需要纯被动观测的窗口中运行。流量和延迟会改变结果，不能将退出码 0 直接解释为核对通过。按输出中的截止时间、错误、样本量、分页覆盖和差异逐项判读。

```powershell
node --use-system-ca tests/audit/public-entry.mjs --live
node --use-system-ca tests/audit/public-sample.mjs --live
node --use-system-ca tests/audit/candidates.mjs --live
node --use-system-ca tests/audit/agent-coverage.mjs --live
node --use-system-ca tests/audit/agent-settlements.mjs --live --fees
node --use-system-ca tests/audit/history-coverage.mjs --live
node --use-system-ca tests/audit/position-window.mjs --live
node --use-system-ca tests/audit/position-window.mjs --live --active
```

- `public-entry` 只读首页、旧书签与未登录状态，不执行 HTML。只保留 Cookie 类型判断，不保留值。
- `public-sample` 使用旧版持仓估算成本口径，仅供基线复盘，不能用来验收新榜。对照 8 张公开榜单，按每张表自己的时间戳复算，不把不同时点的地址集合当成相同排名。金额容差严格小于 0.005 美元，收益率容差严格小于 0.005 个百分点。
- `candidates` 使用本地主线解析器复算当期日榜、周榜候选，比较成交行的量价乘积与来源金额。请求串行并限速，不能代表线上并发预算。
- `agent-coverage` 仅比较同一版本的 Olas 完整年榜与收益额前 100 样本，遇到快照变动即停止。`history-coverage` 按五页成交和两分钟回看窗口测覆盖度。
- `agent-settlements` 读取 Olas 七日榜及公开结算索引。只对完整可归属的样本复算现金流。`--fees` 另读取公开模型请求记录，每个 Agent 至多 2 页。从已报盈亏反推的费用残差仅能用于内部一致性检查。
- `position-window` 固定同一事件时间区间，间隔约三分钟重读，并检查移出记录能否在后续区间找到。`--active` 从日榜候选中选择近期较活跃的五个样本，不能用来估算整体发生率。

基线仅保留[匿名聚合结果](../../docs/evidence/2026-12-28-prelaunch.json)。公开源会变化，历史状态无法据此重建。真实设备和发布结论见[基线验收单](../../docs/incidents/2026-12-28-prelaunch-wallet.md)和[候选复测单](../../docs/incidents/2026-12-28-prelaunch-wallet-recheck.md)。
