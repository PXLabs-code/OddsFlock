# OddsFlock 本地开发交接

**2026-12-28 更新**　[Sites 26](incidents/2026-12-28-public-discovery.md) 已在原域名发布。公开站、本机入口、订阅权益、数据范围和回放假设见[双榜与跟单](discovery.md)。市场页移至公开站和通用 Node 服务的 `/markets/`。下文保留前一版交接背景。

交接日期 2026-12-27 UTC。**从 `main` 开始，使用 [Docker Desktop](docker.md)。钱包功能阻断，V3.2 暂停。** [Sites 22](incidents/2026-12-27-public-readonly-22.md) 已在原公开域名发布，经匿名浏览器与接口核验。V4 个人目录、V5 模拟跟投、V6 策略订阅数据未公开。

隔离候选 `e3656a7` 的[本地记录](evidence/wallet-auth-local-2026-12-27.json)含 96 项钱包单元测试和 360 项模拟浏览器测试，零失败、零跳过。AUTH-03 至 AUTH-13 已在列明环境复核。AUTH-01 域名风险与 AUTH-02 真实签名窗缺失仍阻断。下一步由域名负责人核查告警，当前不要求任何人尝试签名。

## 选择分支

| 分支 | 内容与用途 |
| --- | --- |
| `main` | V3.1 公开只读浏览及本机研究功能。见[当前发布记录](incidents/2026-12-27-public-readonly-22.md)、[BUG 清单](BUGS.md)、[变更](CHANGELOG.md)和[恢复条件](ROADMAP.md)。 |
| `fix/wallet-auth` | 保留原修复分支。整改前的应用基线为 `707e215`，仅用于隔离复现。 |
| [`wip/v3.2`](https://github.com/PXLabs-code/OddsFlock/tree/wip/v3.2) | 保留此前云端进度，当前暂停。基于整改前的 `707e215`，包含未发布的结算状态页改动、5 分钟实验合约、价格采集、执行器、回放、测试和控制台。包版本 3.2.0 是开发标记，尚未达到发布条件。 |

早期钱包整改时，本机旧主线停在 `97a3659`，修复基于远程主线 `707e215`。早期 Sites 发布源码提交 `8f4b082` 属于另一个仓库，不能用它在本仓库检出版本。

## 本地启动

已有本地副本先确认未提交修改，不要覆盖本机 `AGENTS.md` 或 QA 材料。新设备使用[首次启动说明](docker.md)。以下命令适用于已接收修复的工作树。登录回归无需真实钱包、外部 RPC 或生产凭据。

```sh
git status --short --branch
git switch main
git pull --ff-only
docker compose up --build --watch
```

浏览器打开 <http://127.0.0.1:3000/>。本地身份服务使用进程内 SQLite，无需生产密钥或 D1 数据。启动前自动生成公开 SDK。实时行情依赖外部只读服务，离线时相关区域可能提示不可用。

Windows 的 Linux AMD64 容器完成完整回归。ARM64 仿真中的 Chromium 在访问页面前退出，其他两个浏览器的启动探针通过。首台 Mac 需完成[原生复核](docker.md#新-mac-的首次复核)，见 [DEV-04](BUGS.md)。

停签演练使用 `WALLET_READ_ONLY=1` 并重启本机服务。公网来源始终只读，`0` 不能解除。不要把开发服务器绑定到公网接口。不要在有钱包的个人浏览器中测试。

## 先处理钱包登录

1. 先读[事故记录](incidents/2026-12-27-wallet-login.md)、[开发注意事项](development-notes.md)及[验收单](wallet-release-checklist.md)。正式域名曾收到 MetaMask 恶意站点告警。尚未确认解除，申诉文件仅为[草稿](wallet-review-request.md)。请保留安全保护，停止在该域名连接、签名和转账。
2. `707e215` 可以复现同一兜底提示对应多处故障。挑战已签发、未消费无法证明是否进入 `personal_sign`。本分支去掉挑战后的动态加载，区分挑战接收、消息检查、身份复核、签名请求、验签、Cookie 读回和页面就绪。可按需复制本次短编号、阶段、枚举结果和耗时区间，不记录签名内容。详见[故障分析与对照表](incidents/2026-12-27-wallet-auth-acceptance.md)。
3. 下一步由站点安全负责人核对实际托管和域名风险，取得复核与有限测试授权。此分支没有公网解锁参数。若以后调整策略，单独评审且按同一候选构建重新验收。不得为做测试更换域名、关闭钱包保护或忽略警告。
4. 另开终端运行以下检查。两个容器的构建目录、依赖和进程互相隔离。无需在宿主机安装浏览器。旧版对照及宿主机复跑步骤保留在[历史报告](incidents/2026-12-27-wallet-auth-acceptance.md)中。

```sh
docker compose run --rm --build check
docker compose run --rm --build qa
docker compose run --rm --build check npm run check:wallet-release
```

最后一项是独立的证据检查，目前应以非零状态退出。不能将其改写成通过。旧版本对照用例 `test:wallet:baseline` 要在独立的旧构建上操作，严禁用于候选版本验收。

## V3.2 暂停点

- **本地已验证**　标准合约隔离回放覆盖 1,000 个市场、50 个程序控制的钱包、10,000 笔买卖和 5,000 次领取。仅复用 8 组历史观测。它不能证明公网自动结算成功。详情见开发分支中的 `docs/evidence/v32-local.json`。
- **测试网未跑通**　计划在 Base Vibenet 上完成三轮各 10 个市场和两次续期，截止时刻相隔 300 秒，最早核价为截止后 90 秒。首次尝试第二个临时账户未收到测试 Gas，在部署快测合约前退出。未发送本轮 21 笔计划交易。私钥仅在内存中使用，不能续用。不得把这次尝试记作完成。
- **接口与打包未完成**　`/testing/` 和 `/en/testing/` 已有控制台，浏览器测试使用夹具。`/api/v32/status/`、`/api/v32/verify/` 和 `/evidence/v32.json` 尚未完成服务端接入。命令 `verify:v32:site` 指向的 `scripts/v32-site.ts` 尚未创建。Worker 打包清单已要求 `docs/evidence/v32-fast.json`，目前没有已核验的公网归档。禁止复制模拟数据填补。
- **恢复工作时**　先解决钱包安全问题。V3.2 若获准重启，先复核水龙头限制和账户状态，再独立验证快测结算、续期、领取与账本，接好只读接口并复测真实报告。不要自动重发未确认交易，不要在本机启动旧值守任务或跨环境复用凭据。

## 未移交的运行数据

仓库不含生产环境变量、密钥、Cookie、数据库副本、临时账户、原始交易日志、`.px-lab/`、依赖目录及构建缓存。示例配置见 [`.env.example`](../.env.example)。提交代码不代表授权连接真实钱包、广播交易、部署新版本或向第三方发布申诉。
