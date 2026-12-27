# OddsFlock 只读候选验收 · PR 15

**结论**　2026-12-27 21:45:41 UTC 合入主线。[PR 15](https://github.com/PXLabs-code/OddsFlock/pull/15) 的独立构建没有部署。检查时线上仍是 [Sites 20](2026-12-27-public-readonly-20.md)。钱包功能阻断。

## 01　环境、版本与结果

| 记录项 | 结果 |
| --- | --- |
| 预期来源 | https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/ |
| 应用 | 源码 `3a16b7fcf18cbedac4055c722c0cfb43e9a8583e`，合并提交 `f1ecf0a4d33bbc750416f4da61b3de6e47876e36`，文件树一致 |
| SHA-256 | Worker `614f0170faa64b79b1eeeb5233c41fbe0110b78d9bcacbe8ad5a364985ccfc12`，本地归档 `6e45d0abbaefd3b84650a8da82bd7bf27f83e7f4f8968dc655d3bd5d08e992d6` |
| 检查与范围 | 2026-12-27 21:32 至 21:45 UTC，Codex 自动验证。钱包查询、旧持仓页、ETH 报价试算和回执。依赖、迁移、合约与密钥未变更 |
| 真钱包前置条件 | AUTH-01 告警未获解除，AUTH-02 无实际签名窗证据。未加载钱包、签名器、私钥或测试身份，未调整防护。缺少独立安全复核和发布人签核 |

### 真实设备

| 环境 | 首访首页 | 首访预测页 | 登录、刷新与返回 | 退出和重开 | 结论 |
| --- | --- | --- | --- | --- | --- |
| Chrome + 官方 MetaMask 扩展 | 未测 | 未测 | 未测 | 未测 | 阻断 |
| iOS 真机 + MetaMask Mobile | 未测 | 未测 | 未测 | 未测 | 阻断 |
| Android 真机 + MetaMask Mobile | 未测 | 未测 | 未测 | 未测 | 阻断 |

三类设备均停在前置判断。没有采集设备、钱包版本或独立测试账户证据。真实域名告警、一次 SIWE、会话一致性、跨标签退出和二次访问均未获人工确认。

## 02　分层核验

| 层 | 结论 | 证据 |
| --- | --- | --- |
| 单元、安全边界与构建 | 通过 | `npm run check` 通过类型、静态分析、合约检查、462 项 Node 与 21 项 Python 测试 |
| 本机模拟 | 通过 | 无外网 Docker 中 Chromium 桌面和移动尺寸、WebKit iPhone 与 iPad 仿真、Firefox。每配置 8 组 72 项，共 360 项。开发服务器另测 12 项。零失败、零跳过 |
| Worker、D1 与来源 | 通过 | Worker 7 项、归档保护 1 项、本地 D1 3 项。公开域名绑定产物在 Chromium 与 Firefox 各 1 项离线检查，隔离 `.invalid` 产物在 Chromium 和 WebKit 各 1 项 |
| 只读候选浏览器 | 通过 | Chromium 主流程 56 个检查点，公开示例钱包、断网重试、ETH 市场和回执 24 个检查点。页面用本地候选 Worker，行情与公开样例通过匿名只读请求核对 |
| 本候选正式接口与浏览器 | 未测 | 没有独立发布此提交。在 Sites 20 的扩展测试中发现语言切换丢失份额和方向，修订后对最终产物单独验收 |
| 真实钱包 | 阻断 | 受控测试不构成真实钱包授权或告警解除依据 |

隔离环境测试风险优先、拒签、超时、切链、多钱包、账户切换、跨标签、断网、挑战校验、只读降级及恢复。测试未使用真实钱包或向测试网提交交易。

**后续处置**　保留 Sites 20 只读基线。安全负责人需核实告警与正式来源，取得解除凭证和独立复核。具体负责人、真机复核日期及放行时间未指定。域名、构建、网关或钱包版本变化后重新验收。

## 03　离线材料

`npm run check:wallet-release` 返回 `BLOCKED AUTH-01_READ_ONLY EVIDENCE_MISSING_INCOMPLETE_OR_FAILED`。未建立实际钱包凭证，未将模拟结果填入[真实设备验收单](../wallet-release-checklist.md)。
