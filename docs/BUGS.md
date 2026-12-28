# OddsFlock 钱包故障清单

2026-12-27 UTC · `fix/wallet-auth` · 基线 `707e215`。每条的“复现”与“实际”指修复前或文中指定的对照构建。`VERIFIED` 限于列明的隔离环境，不代表实机验收或上线。现场问题单独跟踪，未使用 `CLOSED`。详见[验收报告](incidents/2026-12-27-wallet-auth-acceptance.md)。

| 编号 | 优先级 | 状态 | 影响 |
| --- | --- | --- | --- |
| AUTH-01 | P0 | BLOCKED | 正式来源曾被 MetaMask 标为危险，不能引导用户连接 |
| AUTH-02 | P0 | BLOCKED | 真实用户点击后未见签名窗，本次现场中断点未知 |
| AUTH-03 | P0 | VERIFIED | 挑战后加载代码失败、复核失败或 RPC 出错均只给出笼统提示 |
| AUTH-04 | P0 | VERIFIED | 嵌套风险被普通错误遮盖，可能继续申请添加网络 |
| AUTH-05 | P0 | VERIFIED | 风险停止局限于单页，旧页面和业务入口仍可发请求 |
| AUTH-06 | P0 | VERIFIED | 异步等待、取消、超时与迟到响应可能导致重复请求或错误恢复 |
| AUTH-07 | P0 | VERIFIED | 验签响应丢失时，Cookie 已建立但表单不能确认当前签名钱包 |
| AUTH-08 | P0 | VERIFIED | 多标签同时替换同一旧凭据，收到多个互相覆盖的挑战 |
| AUTH-09 | P1 | VERIFIED | 异常来源、查询串和 Cookie 缺失的错误分类不准确 |
| AUTH-10 | P1 | VERIFIED | 存储受限时另一标签页退出，原页面仍显示可签名 |
| AUTH-11 | P1 | VERIFIED | 同一 Provider 先注入后通告，身份提示无法用于刷新恢复 |
| AUTH-12 | P0 | VERIFIED | 旧验收范围不足，不能单靠模拟通过作发布判断 |
| AUTH-13 | P1 | VERIFIED | Windows 的换行、路径和脚本差异阻碍本机验收 |
| DEV-01 | P1 | VERIFIED | Docker 内显式绑定 0.0.0.0 时，同源会话返回 403 |
| DEV-02 | P1 | VERIFIED | 开发页在 IPv4 回环地址下无法完成热更新连接，登录入口不可用 |
| DEV-03 | P2 | VERIFIED | 开发监听首次遍历整个工作树，启动期间遗漏修改 |
| DEV-04 | P2 | BLOCKED | x86 主机仿真 ARM64 时 Chromium 不能打开空白页，缺少原生 Mac 浏览器结果 |

## AUTH-01 · 正式来源风险

- **复现和实际**　只依据[历史事件](incidents/2026-12-27-wallet-login.md)及用户反馈。连接时钱包显示“悪質 — 危険フラグ付き”。本次未重访、未连接。此时尚未显示 SIWE，无法归因于消息格式、余额或某个供应商。
- **预期和根因**　最终域名应在保护开启时通过安全检查。判定来源、触发原因和解除状态未知。
- **处理和文件**　保留只读限制，按 [验收单](wallet-release-checklist.md)查域名、部署和供应链。`docs/wallet-review-request.md` 仅为草稿，未对外提交。
- **回归、验收和剩余风险**　`tests/wallet-readonly.spec.ts` 与 `tests/wallet-artifact.integration.ts` 只能核实本地停止。待域名所有者提供排查、官方复核和独立确认。站点 18 仍可能显示钱包入口。

## AUTH-02 · 真实签名窗缺失

- **复现和实际**　历史用户已确认账户与网络，点击请求签名后未见弹窗。同期有未消费挑战，无对应验签成功证据。安全事件未解除，不在原站复现。
- **预期和根因**　一次明确授权后只能有一份正确 SIWE。汇总记录未关联个人尝试，无法判断请求是否到达扩展，也无法证明两次现象同因。可能中断点见 AUTH-03、04、06。
- **处理和文件**　`src/web3/client.ts` 与 `src/components/wallet-diagnostics.tsx` 提供本地最小诊断，`scripts/wallet-baseline.ts` 可复核旧行为。
- **回归、验收和剩余风险**　13 组隔离对照已复现相同症状。需在 AUTH-01 解除且获授权后，由独立人员记录官方钱包的安全提示、实际弹窗与阶段。仍阻断。

## AUTH-03 · 挑战后的故障不可区分

- **复现和实际**　在 `707e215` 丢弃挑战响应、阻止 SIWE 分块、让 `eth_accounts` 或 `eth_chainId` 返回内部错误。四者均已签发挑战，均无签名 RPC；将相同错误注入 `personal_sign` 又会得到相同页面提示。
- **预期和根因**　旧版在挑战后动态加载校验逻辑，随后复查钱包，多个异常落入同一兜底提示。需要明确知道是否进入签名请求。
- **修复和文件**　`src/web3/client.ts` 静态导入 SIWE，保留完整原文比对。`src/web3/login-diagnostics.ts` 只输出允许的阶段与错误码，`src/components/wallet-diagnostics.tsx` 只展示本页最近一次尝试，允许主动复制无身份信息的短编号、阶段、错误码与耗时区间。
- **回归、验收和剩余风险**　`wallet-failures.spec.ts`、`wallet-interruptions.spec.ts`、`wallet-login.test.ts` 通过。挑战后无需再加载校验分块。进入 RPC 阶段仍不能证明用户看到弹窗。

## AUTH-04 · 风险优先级与异常封装

- **复现和实际**　切网抛出 `4902`，同时在 `data.originalError.cause.message` 放入明确风险。对照曾继续申请一次 `wallet_addEthereumChain`。钱包桥还可能把异常作为正常返回值交付。
- **预期和根因**　明确风险必须压过添加网络、拒绝或普通内部错误。旧解析范围不足，无法覆盖嵌套异常。
- **修复和文件**　`src/web3/login-diagnostics.ts` 有界检查已知字段、循环及异常 getter。`src/web3/client.ts` 同时检查成功返回和拒绝值。仅明确拒绝且无更高优先级阻断的未知链才可提议加链。普通 `4001` 单独归为拒绝。
- **回归、验收和剩余风险**　`tests/wallet-client.test.ts`、`tests/wallet-login.test.ts`、`tests/wallet-review.spec.ts` 通过，风险分支额外加链为 0。页面看不到扩展内部所有提示，提供用户主动停止。

## AUTH-05 · 缺少站点级停签

- **复现和实际**　旧版模拟明确风险后，另一个已打开标签页和刷新后仍能选钱包。服务端缺少一致的停止条件。
- **预期和根因**　只读时仍可匿名浏览和退出，但连接、签名、授权、发单、预测提交和会话写入均应停止。旧保护只保存在局部视图。
- **修复和文件**　`src/web3/wallet-policy.ts`、`wallet-action.ts`、`src/components/wallet.tsx`、`wallet-paused.tsx`、`src/components/{agents,v3,v31}/`、`src/{eth,v3}/checkout.ts`、`src/v31/wallet-checkout.ts` 在界面和调用前拦截。`worker/index.ts`、`src/app/api/wallet/route.ts`、`src/app/[...agent]/route.ts`、`src/web3/auth/{worker,server}.ts` 和 `src/agents/server.ts` 拒绝写入。
- **回归、验收和剩余风险**　`wallet-policy.test.ts`、`wallet-readonly.spec.ts`、`wallet-safety.spec.ts`、`worker.test.ts`、`d1.integration.ts` 及真实打包字节的离线浏览器检查通过。存储全禁时只能使用页面内存和可用通道。无法撤回已发到外部钱包的请求，也无法让未部署的旧网页自动升级。

## AUTH-06 · 请求等待、取消与重复

- **复现和实际**　延迟响应至用户激活失效，或挂起授权、签名，再取消、切换账户、断开或让原请求迟到。页面结束等待时，钱包内部请求可能仍在。
- **预期和根因**　浏览器点击有效期与异步请求生命周期不同，EIP-1193 没有统一的撤销接口。不能据此断定历史 MetaMask 一定因手势失效而不弹窗。
- **修复和文件**　`src/web3/client.ts` 在已知激活失效时复用同一挑战等待显式继续，受原期限约束。`src/components/wallet.tsx` 监测身份事件、使用 Web Locks、支持停止和风险报告。每个 Provider 的未完成交互有独立保护。
- **回归、验收和剩余风险**　`signin.spec.ts`、`wallet-safety.spec.ts`、`wallet-interruptions.spec.ts` 验证取消、超时、迟到、重入和停签中验签成功返回后的精确撤销。响应损坏或撤销失败时不推断已退出，提示现存会话并支持显式退出。无回调时不可自动重发。手势与真实扩展行为仍需人工观察。

## AUTH-07 · 会话和钱包不一致

- **复现和实际**　保留验签成功的 Cookie，丢弃响应正文。旧顶栏有会话标记，预测表单仍要求登录，刷新不能恢复完整业务状态。
- **预期和根因**　验签结果未知时不得重签。旧逻辑将会话、钱包绑定与界面就绪混用，无法安全确认当前签名对象。
- **修复和文件**　`src/web3/client.ts` 和 `src/components/wallet.tsx` 分开处理 Cookie 快照和 Provider。验签回包不确定时只对匹配已复核身份的会话提供定向恢复。清空钱包提示后，用户可选择已连接钱包，只读取会话、账户与链。`src/components/v31/forecast.tsx` 同步表单状态。
- **回归、验收和剩余风险**　`wallet-failures.spec.ts`、`wallet-session-sync.spec.ts` 验证同账户恢复、异账户不恢复和 Cookie 阻止。wallet-recovery.spec.ts 另测丢失钱包选择、时钟偏差与连续三次回读失败。成功恢复仍只签一次、验一次。无法回读时保持停签。

## AUTH-08 · 替换旧挑战的竞争

- **复现和实际**　用同一有效会话或同一个已放弃的挑战 Cookie 并发申请三次。对照的放弃挑战路径可得到三份新挑战。
- **预期和根因**　应只有一个请求可以替换旧凭据。读取旧状态和签发操作分离，且已移除的旧记录不能为后到请求提供互斥。
- **修复和文件**　`src/web3/auth/store.ts` 与 `server.ts` 对会话快照执行条件更新，待处理凭据按旧摘要保留 15 秒替换窗口，冲突返回 `409` 且无新 Cookie。过期后仍允许显式恢复。
- **回归、验收和剩余风险**　`tests/wallet-auth.test.ts` 和 `tests/d1.integration.ts` 均验证一个成功、两个冲突。没有共同 Cookie 的全新标签页需结合 Web Locks 与最终身份读回，不能靠服务器猜测浏览器身份。兼容旧客户端省略 `expected` 的边界见[协议](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/docs/auth.md)。

## AUTH-09 · 来源与会话错误分类

- **复现和实际**　传入空来源字面值 `null`、非规范来源、带查询串的钱包 URL，或在验签时去除挑战 Cookie。旧本地适配器可能报 503 或接受带查询串的请求，凭据缺失与过期难以区分。
- **预期和根因**　来源应在构造 URL 前校验。登录数据不得进入 URL。缺失 Cookie 需与过期、已消费及数据库异常区分。
- **修复和文件**　`src/app/api/wallet/route.ts`、`src/web3/auth/{server,worker}.ts` 及 `src/web3/client.ts` 校验来源、Host 和协议，拒绝查询串，映射 `origin`、`cookie`、`expired`、`unavailable`。
- **回归、验收和剩余风险**　`wallet-auth.test.ts`、`wallet-policy.test.ts`、`worker.test.ts` 通过。网关是否正确保留生产请求头和安全 Cookie 仍待核对。

## AUTH-10 · 存储受限下跨标签退出

- **复现和实际**　在中间候选禁用钱包偏好读写，另一标签退出。原页曾继续显示已就绪。
- **预期和根因**　偏好不可用时不会产生相应存储变更事件，不能只依赖该事件清理 UI。
- **修复和文件**　`src/components/wallet.tsx` 添加不含会话内容的通道通知和前台重读，身份未知时清除业务签名能力。`src/web3/wallet-policy.ts` 为风险位增加会话存储后备。
- **回归、验收和剩余风险**　`tests/wallet-session-sync.spec.ts` 验证有无通道、断网、恢复、用户报告和刷新。所有共享机制都不可用时，后台 UI 可能到返回前台才更新，敏感操作前仍需复查服务端状态。

## AUTH-11 · 后备钱包遮蔽正式通告

- **复现和实际**　先提供 `window.ethereum`，收到发现请求后异步通告同一个对象。中间候选 `xvDBOT2GXpA_Nb5xZ1_xv` 的新增用例停在正式标识断言，回退标识不会用于跨刷新恢复。
- **预期和根因**　旧去重集合忽略后续同一对象。只能为同一个 Provider 补全一次元数据，不能因为名称或自报标识相同切换钱包。
- **修复和文件**　`src/web3/client.ts` 允许一次同对象替换，`src/components/wallet.tsx` 按对象去重并在复核时再次检查冲突。
- **回归、验收和剩余风险**　`wallet-login.test.ts` 验证列表上限与重复通告。`wallet-review.spec.ts` 另测完成登录后才通告的场景，只有对象相同、无冲突且仍为原会话的提示才更新。修正仿真通告的发送时序后，五个配置均通过。`wallet-safety.spec.ts` 覆盖恢复及迟到冲突。仅用元数据选择候选，最终始终验证实际账户、链与会话。真实扩展注入顺序仍待实测。

## AUTH-12 · 证据缺口

- **复现和实际**　此前 `e2e:wallet` 只选部分用例，真实钱包证据缺失时程序测试仍可全绿，旧公网检查脚本也未根据事件主动停止。
- **预期和根因**　模拟钱包、接口、扩展和两部真机须分别核查，缺项即停。旧流程依赖人工记忆。
- **修复和文件**　`scripts/wallet-regression.mjs`、`wallet-reporter.mjs`、`check-wallet-release.ts`、`wallet-acceptance.ts`、`verify-site-wallet.ts`、`verify-wallet-browser.ts`、`playwright.config.ts`、`package.json` 和[签核模板](wallet-acceptance.template.json)。
- **回归、验收和剩余风险**　`tests/wallet-acceptance.test.ts` 验证漏项、跳过、风险、把自动化凭证填入真机行、旧产物和自我复核被拒。当前实际材料检查返回阻断。代码不能认证签核人的真实身份或替代人工审计，外部流水线尚未接入。

## AUTH-13 · Windows 无法复核发布产物

- **复现和实际**　旧静态构建使用 POSIX 环境变量语法。自动换行影响 SQL 摘要、公开说明和 SDK 校验。Windows 的 Next 路由数据文件、tar 行尾及符号链接权限亦影响本机检查。
- **预期和根因**　各系统应验证相同字节和路径白名单。问题来自构建对路径、shell 和换行的假设。
- **修复和文件**　`.gitattributes` 固定相关文件为 LF，`scripts/build-static.mjs`、`build-worker.mjs`、`release-inputs.mjs`、`package-site.mjs` 与 `tests/worker-guard.test.ts` 处理精确路由映射和平台差异。未修改已应用 SQL、哈希、SDK 证据或安全阈值。
- **回归、验收和剩余风险**　打包、负向篡改检查、匿名 API 和签名预测 API 回归通过。当前 Windows 不允许创建文件符号链接，其负向用例使用实际 NTFS 目录联接验证同一拒绝逻辑。其他系统仍执行文件符号链接检查。

## DEV-01 · Docker 开发实例拒绝同源会话

- **复现和实际**　开发服务显式传入 `--hostname 0.0.0.0`，Windows 分别通过 `127.0.0.1` 与 `localhost` 同源查询会话，均返回 403。健康检查无法通过。
- **预期和根因**　同源匿名会话应返回 200。Next 用显式主机名构造内部请求 URL，触发原有非回环拦截。
- **修复和文件**　[Dockerfile.dev](../Dockerfile.dev)沿用默认监听方式。[Compose](../compose.yaml)只把相同端口发布到宿主机 IPv4 回环地址。[健康检查](../docker/health.mjs)验证匿名会话和只读标志，不更改服务端校验。
- **回归、验收和剩余风险**　两种本机来源均为 200，外部来源与字面量 `null` 均为 403。自定义端口停签时查询与退出为 200，挑战、验签及收藏写入为 403。ARM64 仿真验证同源 200、跨源 403。仍需在原生 macOS 上复核 Docker Desktop 网络配置。

## DEV-02 · 开发资源未允许 IPv4 回环主机

- **复现和实际**　会话接口可用，但 `127.0.0.1` 首次载入后钱包按钮仍禁用。Windows 浏览器的首轮开发页登录回归 8/12，4 项失败或超时。相同服务在 `localhost` 能交互。
- **预期和根因**　两个入口都应完成页面初始化。观察到 `/_next/hmr` 在 IPv4 地址下无接收帧且发生连接错误，开发服务器记录了来源阻断，客户端尚未发起会话查询。
- **修复和文件**　[next.config.ts](../next.config.ts)给开发资源增加精确的 `127.0.0.1` 例外。钱包 API 无变化。新增[开发模式测试配置](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/scripts/docker-dev.config.ts)并由 [QA 入口](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/docker/wallet-qa.sh)调用。
- **回归、验收和剩余风险**　两种主机的开发连接均收到帧且无连接错误，钱包入口可交互。Windows 宿主机和 Linux 容器分别独立跑过 12/12。该检查不覆盖真正的扩展或移动钱包。

## DEV-03 · Compose Watch 首次同步过慢

- **复现和实际**　开发副本含多套浏览器和本地依赖缓存。以根目录做初始同步时，探针创建后未在预期时间内同步，监听器稍后才报告就绪。
- **预期和根因**　大目录的初始扫描延后了事件监听。常用项目目录应可以独立增量更新。
- **修复和文件**　[Compose](../compose.yaml)改为分目录监听。启动时带 `--build`，以当前源码建立初始镜像。宿主机依赖、浏览器、Git 元数据与构建产物不在监听范围。
- **回归、验收和剩余风险**　Windows 临时静态文件的新增、修改和移除均在运行中的容器内得到确认。另从独立工作树运行 `docker compose up --build --watch`，在 Chromium 中把临时 React 组件计数设为 1，再编辑源码。页面自动更新文字，计数仍为 1。离线期间的变化需要重建。其他 Docker Desktop 文件系统后端仍须实测。

## DEV-04 · ARM64 仿真中 Chromium 子进程退出

- **复现和实际**　在 x86 Windows 的 Docker Desktop 中交叉构建 `Dockerfile.dev` 的 `qa` 目标，指定 `linux/arm64`。容器使用 `--network none` 和 1 GB 共享内存。Playwright 默认启动 Chromium 后，`browser.newPage()` 即失败，尚未访问项目页面。QEMU 报信号 5，Chromium 记录子进程启动失败及 GPU 进程不可用。
- **预期和定位**　应能打开空白页并渲染静态文本。ARM64 浏览器版本可读，动态库解析成功。更换仿真 CPU 后仍失败。已定位到此环境中浏览器的进程启动，底层原因未确认。不能据此推断原生 Mac 表现。
- **处理和文件**　保留 [Dockerfile.dev](../Dockerfile.dev) 的原生架构选择和完整测试。未更改浏览器安全设置。按 [Mac 复核步骤](docker.md#新-mac-的首次复核)在对应原生设备运行。
- **回归、验收和剩余风险**　同一仿真环境的 Firefox 和 WebKit 静态渲染通过。原生 Linux AMD64 容器通过全部浏览器回归。ARM64 仿真下的完整 Chromium 结果仍缺失，原生 Apple Silicon 尚未验收。
