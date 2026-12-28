# PredictX 钱包登录第一阶段验收报告

2026-12-27 UTC · `fix/wallet-auth` · **本地应用层已整改，真实 MetaMask 验收阻断，禁止开放钱包功能。**

下文为[发布验收单](../wallet-release-checklist.md)的本轮副本。历史事实见[事故记录](2026-12-27-wallet-login.md)，逐项复现、处理文件和剩余风险见 [AUTH-01 至 AUTH-13](../BUGS.md)。本轮没有向公网发布、合并主线、提交外部复核、访问被标记站点或使用个人钱包。站点 18 可能仍展示连接入口。

## 01　环境、版本与结果

| 记录项 | 本轮记录 |
| --- | --- |
| 来源和版本 | 最后已知正式来源为 `https://predictx-sim-26381.bubblymyrtle512.chatgpt.site`，Sites 18，发布仓库 `8f4b082`。本地应用 3.1.0，无新发布编号。没有已验证的公网只读回退版本。 |
| 代码与保留分支 | `origin/main@707e215a46a2bbe2134aa440f61eae27fc20aea5` 为基线。本地 `main@97a3659` 保留。`wip/v3.2@292d0b271335055602d44d46b9c8685b91ee60fa` 保留并暂停。 |
| 候选代码 | 认证修复 `741b190ac3a8758e4d56163a892f23d759398103`，含回归和验收工具的完整候选 `e3656a7e9c69990c4cb70677b26d6bd5036966dc`。后续报告提交不改变应用。 |
| 构建 | 基线 Next `GHixc-UpV3ezYTEwYFZCL`，整改 Next `lK0eNdY0fcaln238Wcr9A`。独立只读 Worker 绑定 `https://predictx.invalid`，SHA-256 为 `95e7c5a183e7f78c442fbb771a149ee88ca26c34a4cb84020ca6b76c62f0eb2a`。 |
| 时间与职责 | 12 月 27 日约 10:48 UTC 开始旧构建故障对照。Web3、后端、前端分别检查钱包调用、会话边界和界面状态。独立 QA Agent 做基线及追加复测，主 Agent 交叉审查、整合、复跑。最终各组时间见[本地计数](../evidence/wallet-auth-local-2026-12-27.json)。没有真人安全审计或发布签字。 |
| 账户与环境 | Windows 本机，Node 24.13、npm 11.6。仅临时 EOA 与隔离 Provider，使用本机 SQLite、D1 模拟器及浏览器临时配置。登录无需余额或链上交易。未读取个人钱包，未更改钱包保护设置。 |
| 涉及入口与依赖 | 首页、`/agents/?publish=1`、持仓、授权及交易入口共用保护。未增加应用依赖或改迁移。浏览器和 Miniflare 为本机测试工具。 |
| 阻断 | **AUTH-01** 连接账户时出现过恶意站点告警，无官方解除证据或复核编号。**AUTH-02** 随后出现未见签名窗的反馈，个人请求与匿名计数不能关联，确切中断点未核实。 |

### 真实钱包检查到前置判断即停止

| 环境及版本 | 首页首次 | 预测页首次 | 回访和刷新 | 退出后重开 | 证据 |
| --- | --- | --- | --- | --- | --- |
| 桌面 Chrome + 官方 MetaMask 扩展 | 阻断 | 阻断 | 阻断 | 阻断 | 未测，未载入扩展 |
| iOS 真机 + MetaMask Mobile 内置浏览器 | 阻断 | 阻断 | 阻断 | 阻断 | 未测，无设备记录 |
| Android 真机 + MetaMask Mobile 内置浏览器 | 阻断 | 阻断 | 阻断 | 阻断 | 未测，无设备记录 |

**恢复验收的责任与条件**

1. 域名和托管负责人先确认所有权、DNS、证书、跳转链、第三方资源、脚本摘要、网关透传、CSP、COOP、Cookie 属性、Worker 绑定和实际发布构建。留存审查结果，先排除站点或供应链问题。由获授权人员使用[复核草稿](../wallet-review-request.md)向官方渠道提交必要材料，取得处理编号与解除凭证。不得假定误报。
2. 独立安全负责人核对解除凭证、候选来源、构建和只读回退方案。当前代码对所有非回环来源固定只读。将来启用同源受控测试需要新的评审、限定授权和同一构建的重新验收。禁止更换域名躲避检测、关闭保护或忽略警告。现在不执行以下操作。
3. 获准后由真人测试员在三种环境分别准备两个独立干净配置，使用官方钱包、全程开启保护、独立零资产测试身份。分别从首页和预测页首次进入。检查打开页面没有自动请求，域名、账户和 Base Vibenet 链号 `84538453` 一致。取消复核不得签发挑战。明确确认后只允许一份 SIWE，核对用途、时间和域名。任何警告、额外权限、授权或交易请求都立即停止。
4. 每个入口核对真实弹窗、验签、会话读回、顶栏与表单、后台返回、刷新、跨页退出和重开。只记录版本、语言、独立证据编号、脱敏阶段、是否亲眼看到提示、请求次数与核对结果。不得采集钱包地址、原文、签名、Cookie、HAR、私钥或助记词。任一步失败均保持阻断并回到相应问题单。

## 02　异常分支与发布决策

### 旧构建复现与定位

在 `707e215` 的生产模式构建上，使用干净的本机 Chrome 159.0.8154.113 和注入式测试钱包。共 13 个独立上下文，11 次本地挑战，13/13 复现断言符合预期。这里的通过表示对照行为被可靠观察到，包含有意制造的失败。下表数字依次为每个用例的挑战、`personal_sign`、验签请求次数。各行互斥。

| 故障注入 | 用例数 | 次数 | 旧行为与新版本可核对的停止点 |
| --- | ---: | --- | --- |
| 正常对照 | 1 | 1 / 1 / 1 | 顶栏和表单均可用。新版本须完成 `session_confirmed` 和 `application_ready`。 |
| 连接时普通拒绝、明确风险伴随拒绝 | 2 | 0 / 0 / 0 | `account_request` 区分 `USER_REJECTED` 和 `SECURITY_RISK`，明确风险停止后续操作。 |
| 服务端挑战成功但客户端丢失响应 | 1 | 1 / 0 / 0 | 旧提示“网络或钱包未响应”。新报 `challenge_request / API_NETWORK`。 |
| 阻断挑战后加载的 SIWE 分块 | 1 | 1 / 0 / 0 | 同一旧提示。尚未复查账户或链。改为预先加载校验逻辑，错误消息仍在 `siwe_validation` 拒绝。 |
| `eth_accounts`、`eth_chainId` 分别返回内部错误 | 2 | 1 / 0 / 0 | 同一旧提示。新报 `signer_recheck / ACCOUNT_READ_FAILED` 或 `CHAIN_READ_FAILED`。 |
| `personal_sign` 返回 `-32603` | 1 | 1 / 1 / 0 | 同一旧提示。新报 `signature_requested / PROVIDER_INTERNAL`。已经调用 Provider，弹窗是否显示仍需人观察。 |
| 签名时普通拒绝、风险伴随拒绝、已有待处理请求、虚拟时间推进 301 秒 | 4 | 1 / 1 / 0 | 分别为 `USER_REJECTED`、`SECURITY_RISK`、`REQUEST_PENDING`、`WALLET_TIMEOUT`。晚到结果不能触发验签。旧风险提示在另一个标签和刷新后失效。 |
| 验签响应头及 Cookie 已到，正文丢失 | 1 | 1 / 1 / 1 | 同一旧提示。重载后顶栏有会话、表单仍要求登录。新报 `signature_verified / API_NETWORK`，可主动只读核对已有会话与钱包，不重新签名。 |

**结论**　旧版同一句提示覆盖签名前、签名调用中和验签后三类故障。一次未消费挑战只能说明服务端见过挑战，无法由此证明签名 RPC 发出、用户拒绝、弹窗被拦或安全告警是唯一原因。首次告警发生在连接阶段，早于 SIWE。第二次现场缺少同一尝试的阶段记录。没有证据支持修改签名参数、放松验签或要求充值。

逐步核查依据为 [MetaMask 安全提示](https://support.metamask.com/stay-safe/safety-in-web3/deceptive-site-ahead-when-trying-to-connect-to-a-site/)、[MetaMask 签名说明](https://docs.metamask.com/metamask-connect/evm/guides/sign-data/)、[EIP-1193](https://eips.ethereum.org/EIPS/eip-1193)、[EIP-4361](https://eips.ethereum.org/EIPS/eip-4361) 和 [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963)。保留 UTF-8 消息转十六进制后在前、地址在后的 `personal_sign` 参数。`4001` 本身按用户拒绝处理。只有明确风险信号或用户报告才标记钱包风险。Provider 名称及自报标识不能证明官方身份。

### 修复与反例复核

- [钱包调用](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/web3/client.ts)和[阶段分类](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/web3/login-diagnostics.ts)区分发现、授权、链、挑战接收、消息校验、签名前后复核、等待签名、收到签名、验签和会话。嵌套风险伴随 `4902` 曾触发一次添加网络，回归为零。手势失效或页面隐藏时等待用户在有效期内继续同一挑战。超时、取消及重复点击不自动重发，页面无法撤回已交给钱包的弹窗。
- [界面状态](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/components/wallet.tsx)与[诊断](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/components/wallet-diagnostics.tsx)独立显示会话和钱包。会话已存在但偏好丢失时可只读选回匹配钱包，账户或链不符均停。出现风险就停止，验签途中停止时尝试精确撤销。结果未知时说明会话可能保留并提供退出。诊断仅在本页保留本次随机短编号、固定阶段与错误码、结果及耗时区间，用户主动复制。编号不能关联服务端身份。
- [服务端](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/web3/auth/server.ts)和[存储](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/web3/auth/store.ts)校验来源、会话快照、有效期与一次性消费。并发替换同一旧凭据的三次请求由三个成功变为一次成功、两次冲突。五分钟挑战、八小时会话，隔离测试验证重放、过期、Cookie 缺失和会话轮换。新界面退出时比对目标快照，兼容旧接口的无快照退出。
- [只读策略](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/web3/wallet-policy.ts)、[业务操作保护](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/src/web3/wallet-action.ts)和 [Worker](../../worker/index.ts)共同限制非回环环境。匿名读取及退出仍可用。已打开页面通过存储事件、可用的广播通道与前台复核传播状态。所有共享存储和通道都被禁用时，不保证后台标签立刻更新。仅本机可用 `WALLET_READ_ONLY=1` 演练停签。
- 交叉审查发现后备 Provider 遮蔽延迟通告，以及登录之后才到达的通告没有更新恢复提示。中间候选分别出现 8/9、3/4。只允许同一对象补全一次，遇到标识冲突不切换对象。另复核本机提供的 QA-01 至 QA-03 反馈。它们只提供线索，独立复现结果以上述测试为准。未纳入资金或新交易功能开发。

### 核查独立证据

| 必测层 | 通过 / 失败 / 跳过 | 证据与异常处理 |
| --- | --- | --- |
| TypeScript、ESLint、静态 Worker 和常规 Next 生产构建 | 通过 | `typecheck`、`lint`、`build:worker`、`build` 均退出 0。 |
| 钱包身份及安全边界 | 96 / 0 / 0 | `test:wallet` 分别为服务端 29、客户端 13、登录流程 45、策略 4、签核检查 5。 |
| 本机桌面与移动端模拟钱包 | 360 / 0 / 0 | [各组时间、测试指纹及计数](../evidence/wallet-auth-local-2026-12-27.json)。5 个配置各 72 项，零重试。 |
| Worker 接口、归档保护、D1、产物浏览器 | 12 / 0 / 0 | `test:worker` 6、`test:worker-guard` 1、`test:d1` 3、`test:wallet:artifact` 2。 |
| 相关业务边界 | 50 / 0 / 0 | `test:agent-api` 12、`test:v31:api` 30、`test:v31:wallet-checkout` 8。最后一组使用本机 Anvil，在业务保护改动后检查。未向测试网或主网提交交易。 |
| 正式来源应用接口与浏览器 | 阻断，未测 | 两个旧公网验证脚本在网络请求或浏览器启动前退出 1。未对线上可用性作结论。 |
| 官方扩展及两类移动真机 | 阻断，未测 | 见第 01 节。无独立验收记录。 |
| 完整发布回归和外部安全审计 | 未测 | 本轮限身份与直接相关模块。未运行覆盖全产品的 `npm run check`。 |

**浏览器矩阵**　Playwright 1.66.1。Chromium 161.0.8219.4 桌面和触控手机尺寸、WebKit 27.2 的 iPhone 13 和 iPad Pro 11 仿真、Firefox 162.0.1。每个配置都完成 `signin` 12、`wallet-review` 4、`wallet-failures` 13、`wallet-interruptions` 11、`wallet-safety` 12、`wallet-session-sync` 9、`wallet-readonly` 3、`wallet-recovery` 8。本机按项目分四组执行，每组都使用同一构建和测试指纹。40 次运行各有独立服务和限流状态，每个套件一个 Playwright worker。最终记录区间为 11:52:12 至 11:57:07 UTC。

**失败与处理过程**　修复候选第一次完整矩阵有 359/360 通过，iPad 仿真在刷新后一次未能恢复。另用隔离副本记录会话读回、发现请求和模拟通告的先后顺序。6 次中有 3 次在 `eip6963:requestProvider` 发出前就发送了手动通告，3 次都失败。此前手动夹具不答复随后的发现请求。页面先读回只读策略，再开始发现，两个时点不同。改为等待新文档的发现请求后再模拟迟到通告，原先的就绪、单次授权和单次签名断言均保留。隔离复测 6/6，随后重新执行上表全部 360 项。首次失败和诊断轮次未计入最终通过数。遇到只发一次过早通告、又不回应发现请求的真实钱包时，仍不能凭名称恢复身份。

**环境差异**　Firefox 在 Windows 进程沙箱内启动超时，获准在沙箱外使用隔离测试配置复跑，仅指向回环服务。Windows 换行与静态路径差异曾造成摘要、SDK 检查和打包失败，修复后回归通过。五个逐字节校验文件与基线原始字节一致。当前系统不支持普通文件符号链接创建时，负向测试使用真实 NTFS 目录联接检查拒绝逻辑。其他系统保留文件符号链接用例。

**Worker 结果的含义**　逐项重算 [构建清单](../../scripts/release-inputs.mjs)中 180 个输入文件的 SHA-256，与本机 `dist/release.json` 全部匹配。原始 `.invalid` 产物在 Chromium、WebKit 中由本机拦截器提供，保留 CSP 和 COOP。检查首页、中英文预测页、持仓和授权五条路径，停用钱包发现及操作。D1 正向测试的[回环适配器](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/tests/wallet-worker-lab.ts)仅在内存中将编译来源字面量绑定到 `127.0.0.1`，不改写磁盘产物或正式站点。不能据此推断生产网关、Cookie 或云端 D1 的实测结果。

### 只在隔离环境中注入异常

- [x] 明确风险优先、普通取消、异常嵌套、多语言、主动报告和跨页停签。
- [x] 拒绝连接或签名、挂起、超时、重复点击、关闭、迟到恢复。未发出第二份签名，不能用迟到结果自动完成登录。
- [x] 切链或添加网络、账户改变、锁定、断开、多钱包冲突、失效手势、切回前台。仅核对既有会话不再请求授权。
- [x] 多标签并发、清除偏好、Cookie 丢失、网络中断、验签响应丢失、会话过期、时钟偏差与限流。
- [x] 错误来源、消息篡改、重放和过期被拒绝。登录流程不发送链上交易、不授权代币。
- [x] 本机停签、只读直达页、旧会话、匿名查询及退出。明确风险不提供站内解除按钮。

### 最终判断

- [ ] 正式域名和真实候选版本一致，所有必测项和独立人工验收通过。**缺少解除凭证和三类真实设备记录。**
- [ ] 独立安全负责人及发布负责人已签核。**未签核。** 版本、来源、网关、钱包版本或产物变化都须重新复核。

| 责任项 | 本轮结论 |
| --- | --- |
| 当前结论及影响范围 | **阻断**。AUTH-01、AUTH-02 未关闭。该构建对非回环来源拒绝钱包登录和相关写入。未部署，无法改变旧页面。 |
| 修复与下次检查 | 本地团队已处理 AUTH-03 至 AUTH-13。收到明确的域名安全处置凭证后，由域名负责人和安全负责人共同核对，再评审同源受控测试。无预定恢复时间。 |
| 测试、复核及发布决定 | 本机自动化与独立 QA Agent 已复核。无人工安全及发布签字，2026-12-27 UTC 不放行。 |

## 03　离线材料检查与复跑

从已保存的候选代码在本机独立目录运行。依赖下载允许访问相应包源，登录测试服务只使用回环地址。保持测试配置与个人浏览器隔离。Windows PowerShell 参考命令如下。Worker 和常规构建按顺序执行，勿在有人使用现有构建时重建。

```powershell
$env:NEXT_TELEMETRY_DISABLED = '1'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path (Get-Location) '.px-lab/browsers'
$env:PX_D1_TOOLS = Join-Path (Get-Location) '.px-lab/d1'
$env:WALLET_ORIGIN = 'https://predictx.invalid'
npm ci --ignore-scripts --no-audit --no-fund
npx playwright install chromium firefox webkit
npm install --prefix "$env:PX_D1_TOOLS" --no-save --ignore-scripts --no-audit --no-fund miniflare@5.20261217.1
npm run typecheck
npm run lint
npm run test:wallet
npm run build:worker
npm run test:worker
npm run test:worker-guard
npm run test:d1
npm run test:wallet:artifact
npm run build
npm run e2e:wallet
npm run test:agent-api
npm run test:v31:api
npm run check:wallet-release
```

如另有隔离的本机 Anvil，可单独运行 `npm run test:v31:wallet-checkout` 复查业务入口。它不属于登录流程。`e2e:wallet` 可用 `-- --project=iPad --spec=wallet-review` 单独定位，子集不能替代全量结果。每次重新构建的 Next ID 和产物摘要可能不同，须分别保存实际值。

**历史故障对照**　另开终端，在新的独立目录启动 `707e215`。保留本分支作为测试端。旧版必须在回环地址独立运行，禁用个人钱包和外部访问。使用独立端口和新进程，防止共享限流计数。

```powershell
git worktree add --detach ../PredictX-auth-old 707e215
Set-Location ../PredictX-auth-old
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run start -- --hostname 127.0.0.1 --port 3100
```

从修复分支终端执行 `npm run test:wallet:baseline`。默认目标为 `http://127.0.0.1:3100/`。需要匹配本轮历史环境时，将 `CHROMIUM_PATH` 指向干净启动的 Chrome 可执行文件。测试结束停止旧进程。只在旧构建上运行该对照，修复候选不应符合旧故障断言。

**材料检查结果**　`npm run check:wallet-release` 退出 1，输出以下三项。它们分别表示公共来源停签、构建未绑定正式来源和缺少完整签核记录。保留[空模板](../wallet-acceptance.template.json)，未用本机计数伪造实测。

```text
BLOCKED AUTH-01_READ_ONLY BUILD_MISSING_OR_MISMATCHED EVIDENCE_MISSING_INCOMPLETE_OR_FAILED
```

材料检查只核实本机文件的结构和关联，不能认证材料真实性，也不具有部署权限。正式安全审查与发布授权仍须独立完成。
