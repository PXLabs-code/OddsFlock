# OddsFlock V3.1 市场续期演练

工具仅支持本次发布的 Base Vibenet 测试工厂 `0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292`，链号 `84538453`。它从 [初始发布证据](evidence/v31-publication.json) 和仓库静态白名单读取来源。没有可配置的 RPC、钱包私钥、目标合约、价格、截止时间或自定义调用参数。市场发现接口不会授予签名或新增白名单的权限。

## 固定的两个轮次

时间均为 UTC。每笔 `roll` 创建一份独立的五市场合约，阈值按原始签名中的美元中位数乘以表内比例，再向下取整到 1e-8 美元。

| 轮次     | 来源合约及市场                                          | 允许发起的时间                  | 下一批截止时间   | 价格比例                       |
| -------- | ------------------------------------------------------- | ------------------------------- | ---------------- | ------------------------------ |
| `hourly` | `btc-hour-b` 与 `eth-hour-b` 各自的 #21                 | 2026-12-27 19:11 至 19:44:30 前 | 2026-12-27 20:00 | 99%、99.5%、100%、100.5%、101% |
| `weekly` | `weekly` 的 #1 和 #2，另核对 `daily` 同编号的同分钟价格 | 2026-12-28 00:11 至 23:59:30 前 | 2027-01-04 00:00 | 90%、95%、100%、105%、110%     |

来源市场必须已完成首锁。整点组还要有同一组合约其余四笔结算的完整回执。周市场的日、周两份证明必须逐字节一致，两份合约的结果可以因阈值不同而不同。已经锁定的历史价格不会因交易所事后修改 K 线而改变。

工厂要求下一批至少提前 15 分钟创建，且前一批截止后 24 小时内完成。命令额外保留 30 秒广播裕度，达到截止边界就停止发起交易。若其他人抢先发布、时间槽被占用、某个阈值与已登记市场重复或首锁来自别的编号，工具停止，不替换参数或临时选择其他来源。

## 先核对配置

使用 Node.js 24，在项目根目录执行。默认只读模式直接核对原始部署收据、工厂与预言机运行时代码、签发账户、引导批次条款和待创建的时间槽。此步骤不读取凭证、调用水龙头或触发签发。

```sh
node --import tsx scripts/v31-roll/index.ts --round both
```

若环境需要受信网络代理，使用 Node 提供的 `NODE_USE_ENV_PROXY=1` 和 `NODE_USE_SYSTEM_CA=1`，保留 TLS 校验。`phase` 表示时间门槛和链上占用情况。`ready` 之后仍须通过完整结算证据核查。

## 有时限的前台执行

[结算工具](v31-keeper.md) 的 `PX_V31_KEEPER_STATE/reports/` 必须保存所选来源组的完整回执。续期使用独立的 `PX_V31_ROLL_STATE`，两个路径都应在仓库外的本地磁盘上并由当前用户独占。以下命令会在开发网上提交真实的测试交易。请只在对应演练窗口内运行。

```sh
export PX_V31_KEEPER_STATE="$HOME/.local/state/predictx/keeper-v31"
export PX_V31_ROLL_STATE="$HOME/.local/state/predictx/roll-v31"
node --import tsx scripts/v31-roll/index.ts --round both \
  --execute-vibenet --ephemeral-faucet --until 2026-12-28T00:50:00Z
```

- `--round` 可选 `hourly`、`weekly` 或 `both`。结束时间必须是未来 24 小时以内的 UTC 秒，且允许所选最后一轮开始。只运行前台进程，不安装定时器服务或后台任务。
- `both` 用一个独立内存账户按小时 BTC、小时 ETH、周 BTC、周 ETH 顺序发出最多四笔交易。首轮两个币种都通过结算报告和签名归档核对后，才向固定开发网水龙头申请一次。请求返回异常时只查余额，不重发。单独执行一轮用一个新账户。私钥不落盘，进程退出后无法取回剩余测试 ETH。
- 仅允许向固定工厂发送零 ETH 的 `roll`。重读来源市场、交易、签名与合约验证结果，核对 SDK 读取的归档证明和区块哈希。再次模拟 `roll`，检查所有目标键均空闲、预测合约地址、gas 与账户 nonce，再对已签封装逐项验收。
- 每笔最多 550 万 gas，价格上限 4 gwei，全账户费用上限 0.04 测试 ETH。隔离链实测每次约 263 万 gas。四笔若均按 1.001 gwei 计价，合计约 0.01054 测试 ETH，具体以开发网回执为准。
- `Ctrl+C`、`SIGTERM` 或续期目录内的 `STOP` 可中止。每笔交易在广播前把原哈希写入 `reserved/`，只发送一次。异常恢复仅查原哈希。若某笔已预留但始终无回执，应人工核对开发网原交易、账户序号与工厂状态。不要删除预留记录、重复领取测试币或重发交易。一个轮次中途丢失账户后，不能自动换账户补齐缺失的一笔。

## 证书与白名单

完整轮次的证书原子写入 `reports/v31-roll-hourly.json` 或 `reports/v31-roll-weekly.json`。公开证书包含原价格证明、源交易与合约、工厂收据、条款摘要和五个阈值，不包含钱包私钥和本地运行配置。可单独复制一份证书给第三方，从同一份受信发布代码和开发网 RPC 复核。

```sh
node --import tsx scripts/v31-roll/index.ts --verify "$PX_V31_ROLL_STATE/reports/v31-roll-hourly.json"
node --import tsx scripts/v31-roll/index.ts --verify "$PX_V31_ROLL_STATE/reports/v31-roll-weekly.json"
```

复核会从链上重建签名数据和调用参数，验证至少三个确认、发送序号、费用、`BatchCreated` 与 `Rolled` 两个事件、派生合约地址、运行时代码、全部五条市场条款和工厂索引。无需到期时的交易所在线数据、签发私钥或操作者的本地数据库。

若完整交易已落地但证书写入被中断，原进程结束并解除停止标记后可重新核对本地已预留的两笔哈希。此模式没有钱包和广播路径，只补写核验通过的证书。

```sh
node --import tsx scripts/v31-roll/index.ts --round hourly --reconcile
```

只有显式添加 `--append-pins` 才会更新 `src/v31/series/published.json`。可随上述前台执行命令使用，也可在单独验证证书时添加。工具重新验证整个证书后才会原子追加两份白名单记录。重复的相同记录保持原样。并发写入、条款冲突、同名不同内容和未经验证的导入都会被拒绝。

```sh
node --import tsx scripts/v31-roll/index.ts --verify "$PX_V31_ROLL_STATE/reports/v31-roll-hourly.json" --append-pins
```

追加白名单后需要重新构建并发布服务，已启动的进程继续使用启动时加载的白名单。续期工具自身不提交 Git、不发布站点、不再次续期。开发网回执确认仍有重组风险，中心化测试签发者和固定 RPC 是明确的信任边界。

## 隔离验收

```sh
node --import tsx --test tests/v31-roll/*.test.ts
```

测试实例只监听 `127.0.0.1`，使用独立的 `31337` 链、临时密钥与模拟时间。回放历史价格以验证两轮流程，不用于真实结算或市场预测。测试覆盖提前拒绝、缺失归档、两组共用账户、四次真实本地工厂调用、二十个新市场、跨合约证明一致性、证书修改检测、只读恢复、重复运行与白名单冲突。

## English operator notes

The fixed Base Vibenet factory accepts two BTC and ETH pairs for this rehearsal. Each transaction creates five deterministic thresholds. The hourly pair references market 21 of each second hourly book. The weekly pair references markets 1 and 2 of the weekly book and cross-checks their signed prices against the corresponding daily markets. The tool checks the previous lock transactions, keeper reports, archive, oracle signature, factory bindings, timing, unused series and exact call simulation. Discovery responses cannot add signing destinations.

Run `node --import tsx scripts/v31-roll/index.ts --round both` for a read-only preflight. The foreground example above requires a dedicated `PX_V31_ROLL_STATE` directory and read access to `PX_V31_KEEPER_STATE/reports`. One ephemeral account can serve both rounds, with one test faucet request and a 0.04 test ETH fee cap. The process only sends fixed zero-value `roll` calls. An uncertain response is reconciled by the original transaction hash. `--reconcile` can rebuild certificates from existing reservations without loading a signer.

Each complete pair produces a public proof in `reports/v31-roll-hourly.json` or `reports/v31-roll-weekly.json`. Verify it with `--verify FILE`. Only an explicit `--append-pins` authorizes updating the static series registry after full verification. Rebuild and deploy the site separately. Launch a fresh keeper with a different private directory and only the two new hourly contracts in scope. The original long-running keeper continues to use the registry loaded at startup. The weekly markets remain open until January 4, 2027.
