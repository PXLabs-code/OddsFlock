# OddsFlock 公开只读版验收记录 · Sites 22

**结论**　2026-12-27 22:48:15 UTC 已在[原公开域名](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/)发布。匿名浏览、报价试算、策略回放、公开合约查询和 Agent 接入指南通过本轮测试。**钱包登录、签名、发布预测和交易仍然阻断。** 遇到 MetaMask 警告请离开并保留全部安全防护。

[市场实测截图](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/docs/public-v22/market.png) · [移动端回放截图](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/docs/public-v22/replay.png) · [Agent 榜](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/agents/) · [接入指南](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/docs/)

## 01　环境、版本与范围

| 记录项 | 结果 |
| --- | --- |
| 应用 | [PR 18](https://github.com/PXLabs-code/OddsFlock/pull/18) 源码 `291c6c7949f7fd5a2804cd27c5733529a22d62f1`，合并提交 `2099511d2c0ebadb14a99b85a2dbb7e7b4608446`，文件树一致 |
| 托管 | 原项目 Sites 22，发布库 `c0b09e967abbcc538b67a7fa19a063d87372e68b`。托管配置、域名、MCP、D1 绑定及三项迁移保持不变 |
| SHA-256 | Worker `5a3484a9812fa3e8d9c6bbd6cbf1d6221c5c1c25b682f7fc932a46b19d810b69`，上传归档 `8e5b9c5df7cf2c527bf04f4e589a1322a1fb752f9d303a6d4f87fec8d93242d3`。对照托管配置、Worker、迁移与索引共 6 个文件，只有 Worker 与上一版不同 |
| 测试 | 2026-12-27 UTC，Codex 自动验证。未变更依赖、合约或生产密钥。没有独立安全签核 |
| 上一版 | [Sites 21](2026-12-27-public-readonly-21.md) 发现慢加载时钱包地址、试算份额与市场系列选择会被重置。只读回退需重新核对来源与构建 |
| 事件 | AUTH-01 缺少危险告警解除证据。AUTH-02 缺少真实用户签名窗证据。未连接真实账户、导入私钥、改变钱包安全设置或广播交易 |

### 合并范围

- [PR 12](https://github.com/PXLabs-code/OddsFlock/pull/12) 整合已提交的 V4.1 数据质量和后续研究代码。[PR 13](https://github.com/PXLabs-code/OddsFlock/pull/13) 和 [PR 14](https://github.com/PXLabs-code/OddsFlock/pull/14) 发布只读入口、策略回放导航及窄屏修复。
- [PR 15](https://github.com/PXLabs-code/OddsFlock/pull/15)、[PR 16](https://github.com/PXLabs-code/OddsFlock/pull/16) 和 [PR 17](https://github.com/PXLabs-code/OddsFlock/pull/17) 改进地址查询、语言切换、历史核验和 Agent 接入。PR 18 修复页面加载期间的输入丢失。
- 比对完整 Git 历史，`fix/wallet-auth` 已包含在主线。`wip/v3.2` 保留一个未合并的五分钟市场实验提交 `292d0b2`，继续暂停。本地未提交的 V6 前端草稿未进入发布。

### 真实设备

| 环境 | 首访首页 | 首访预测页 | 登录、刷新与返回 | 退出和重开 | 结论 |
| --- | --- | --- | --- | --- | --- |
| Chrome + 官方 MetaMask 扩展 | 未测 | 未测 | 未测 | 未测 | 阻断 |
| iOS 真机 + MetaMask Mobile | 未测 | 未测 | 未测 | 未测 | 阻断 |
| Android 真机 + MetaMask Mobile | 未测 | 未测 | 未测 | 未测 | 阻断 |

三类设备均停在前置判断。没有采集设备、钱包版本或独立测试账户证据。正式域名告警、登录签名、会话一致性、跨标签退出和二次访问均未获人工确认。

## 02　分层核验

| 层 | 结果 | 证据 |
| --- | --- | --- |
| 单元与合约 | 通过 | 宿主机和无外网 Docker 的 `npm run check` 均通过类型、静态分析、合约一致性、466 项 Node 和 21 项 Python 测试，零失败和跳过 |
| 隔离钱包模拟 | 通过 | 无外网 Docker，Chromium 桌面与移动尺寸、WebKit iPhone 与 iPad 仿真、Firefox。每配置 8 组 72 项，共 360 项，开发服务器另测 12 项。零失败和跳过 |
| 首次操作与接入 | 通过 | 同一生产构建 `Jvid0tszsEKRIjI3OGrUB`。五种配置各 9 项慢加载、3 项禁用脚本和 4 项接入指南，共 80 项。脚本未就绪时无法误填。匿名会话请求仍在等待时即可操作 |
| Worker 与 D1 | 通过 | Worker 7 项、归档保护 1 项、本地 D1 3 项。首次没有设置模拟器路径，补全 `PX_D1_TOOLS` 后重测通过。正式来源构建在 Chromium 和 Firefox 各 1 项离线检查，独立 `.invalid` 构建在 Chromium 和 WebKit 各 1 项 |
| 正式来源 | 通过 | `npm run verify:public -- --live` 比对 19 个路径上的 23 个页面 URL、安全策略、45 个 JS 或 CSS 资源和 5 份接入文档。79 个响应带托管平台防机器人 Cookie，未观察到应用登录 Cookie。匿名会话为空且只读，`/v4/` 和 `/api/v4/` 返回 404 |
| 正式浏览器 | 通过 | Chromium 156、Firefox 162、WebKit 27.2，每引擎 119 个检查点，合计 357 个。使用临时配置，不加载钱包或扩展。Firefox 临时配置使用云环境根证书，保留 TLS 校验 |
| 正式界面 | 通过 | 158 个页面、宽度与主题组合。检查窄屏布局、横向溢出与 axe 的 WCAG 2.0/2.1 A、AA 规则。自动检查不涵盖全部无障碍要求 |
| 真实钱包 | 阻断 | 三类真实设备均未测。自动测试无法证明告警解除、钱包可用或具备真实资金能力 |

### 公开站复测

| 命令 | 每引擎 | 重点 |
| --- | --- | --- |
| `npm run check:public:flow -- --live` | 4 个视口 × 16 | 搜索、收藏、公开与模拟榜、详情定位、深色模式、报价、语言切换、结算和历史链接 |
| `npm run check:public:browse -- --live` | 3 个视口 × 11 | 核验页保留系列、无效地址拦截、模拟断网、公开示例重试、ETH 滑点、切换语言保留已核验回执 |
| `npm run check:public:guide -- --live` | 2 个视口 × 11 | 中英文接入面板四种选项、工具目录、MCP 与 REST 报价、清空过期上下文、返回原市场 |

- 浏览使用全新匿名配置。应用请求仅涉及普通读取、空会话查询、MCP 发现与只读工具请求。示例钱包和历史回执检查仅允许固定测试网的只读 RPC。未在公网发送登录挑战、验签、发布、结算、交易或资金请求。
- 正式站 Chromium 暂缓脚本与会话响应的 9 个场景通过，涵盖主页、地址查询、结算、回执、接入指南与两种 ETH 试算。无效文本 `invalid` 停留在本机，`787` 份和变更的系列在页面就绪后保留。390 与 1440 像素下，用 Tab 和 Shift+Tab 在四页经过 208 个焦点位置，没有完全遮挡。320、360、390、768 和 1440 像素下的清空按钮均为 44 × 44，图标可见且无遮挡。
- 核对预渲染文档的 531 个链接，395 个页面或锚点链接在站内有对应目标。另检查 25 个不同的同源文档、接口和下载链接及站标。外部区块浏览器链接未计入请求。
- 在 Chromium 的 320 × 568 中文和 1440 × 720 英文视口另测已截止的 `btc-hour-a`，共 12 项。旧链接中的 500 份 NO 不会恢复为可操作报价。结算页保留原系列。MCP 和 REST 均提示更换系列且未请求报价。在接入指南改选周系列后能试算，打开“查看响应”核对 JSON，切回已截止系列会清空旧结果。
- 对照公开 SDK 的 4 份源码、摘要、两份市场证据和站标。TypeScript 与 Python 客户端完成 BTC 只读试算，Python 当次首次报价耗时 847 毫秒。MCP 另测测试 ETH 的 2,500 份 YES 和 1,000 份 NO、周系列测试 pxUSDC 的 100 份 YES 和 500 份 NO。接入指南中的周系列 #1 一份 YES 在 MCP 与 REST 均为 0.500013 测试 pxUSDC。
- `npm run verify:v31:site -- --all-receipts` 核对 7 个系列、160 个测试市场、2 个已结算结果与 1 份历史签名价格证明。此次 V3.1 续期归档回执为 0，不能推断续期已完成。MCP 当次读到 58 个开放、100 个达到结算条件、2 个已结算。另在浏览器核对 6 条既有 V3 测试交易回执，含原始和共享价格结算。未执行任何链上写入。
- 公开预测榜当次为 0。内部模拟榜有 5 类策略、50 个模拟 Agent，各覆盖 8 组行情的 104 个结算市场。独立复算 5,200 条记录，逐个比对胜场、胜率、Brier 分数、累计曲线、净盈亏与回报率，未发现差异。策略共享样本，不能把它们视作 5,200 份独立市场结果。
- V4.2 展示固定抽样的已平仓 ROI 数据覆盖，日、周、月、总榜分别为 10/10、7/10、3/10 和 6/10。不同周期可能重复，无法推算完整账户回报。未公开本地身份、意向、V5 模拟跟投账本或 V6 订阅。

### 首轮异常与复测

- Firefox 桌面有一次等待接入面板成功提示超时。WebKit 在 390 像素下有一次切换语言后 NO 未选中。保留原断言并增加路径和响应状态记录后，Firefox 的 22 个指南检查点及 WebKit 的 119 个流程检查点全部通过。WebKit 另在 390 像素下重复点击 3 轮，在 390、360 和 320 像素下各模拟触屏 1 轮。每轮中英文双向切换后均保留周系列、NO、500 份和试算片段。未定位到首轮两次异常的确切原因，建议下次发布继续复核。
- 接入指南首次在 834 像素宽度检查无效链接时读到浅色。复查发现文档仍在加载，选择框未启用。等待控件启用和页面加载完成后，12 个深色场景通过，未改动站点主题。
- 回查 BTC 历史价格时，第一次资源巡检的 26 个地址有 1 个返回 HTTP 503。MCP 也曾 3 次返回 `SOURCE_UNAVAILABLE`。三家行情源单独读取均返回 200，间隔后资源巡检全部通过，MCP 和界面均取到回查结果。Coinbase 修订历史数据后，三源中位价从签名时的 $49,176.93 变为 $49,171.82，结果仍为 YES。链上以原签名为准。外部行情仍可能短时不可用。见[价格核验截图](https://github.com/PXLabs-code/OddsFlock/blob/da99f5e24b52bf4a9e685407b540224f2785f334/docs/public-v22/settlement.png)。

## 03　离线材料与恢复条件

`npm run check:wallet-release` 返回 `BLOCKED AUTH-01_READ_ONLY EVIDENCE_MISSING_INCOMPLETE_OR_FAILED`。风险优先、拒签、超时、切链、多钱包、账户切换、断网、挑战消费、跨标签会话、只读降级及恢复只在隔离环境模拟。

没有生成实机签核材料，未保存 Cookie 值、账户、登录挑战或用户签名。域名负责人需核对原告警，安全负责人需取得解除凭证并完成独立复核，之后才可按授权安排官方扩展和移动真机测试。复核人和日期尚未指定。见[验收单](../wallet-release-checklist.md)与[事故记录](2026-12-27-wallet-auth-acceptance.md)。
