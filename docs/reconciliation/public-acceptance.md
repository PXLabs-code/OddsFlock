# 公开站访客只读验收

需要按需读取八个周期、比对前后采集时间或核实事故旧记录时，另见[逐期核对工具](public-recovery.md)。[生产观察记录](../incidents/2026-12-29-public-cache.md)单独列出真实与隔离结果。

在仓库根目录用 Node.js ≥22.13 和已安装的项目依赖执行。默认只核对[原公开站](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/)与 [Sites 42 发布记录](../incidents/2026-12-29-independent-public.md)。[固定清单](../../scripts/public-acceptance/sites42.ts)来自该次发布的 Worker，后续工作树改动不会重写基准。

```sh
node --import tsx scripts/audit-public-release.ts
```

核对新版时，将经独立审核的发布包放在本地 `dist/server/index.js`，从对应发布记录取得 Worker 文件的 SHA-256，赋给 `REVIEWED_WORKER_SHA256`。打包文件、托管平台内容和构建清单各有单独的摘要。

```sh
node --import tsx scripts/audit-public-release.ts --worker-sha256 "$REVIEWED_WORKER_SHA256"
```

只接受 64 位小写十六进制值。命令核对本地文件、固定来源和静态资源路径，读取构建工具生成的 JSON 资源表，绝不执行该 Worker。不接收域名、请求头或任意文件路径。线上响应不能用作验收基准。首页和静态资源逐字节匹配只能证明公开前端与基准一致。后端身份、部署编号和绑定需另查发布平台。

## 请求和检查范围

- 42 版最多 17 次串行 GET。总计 60 秒，单次 10 秒，不跟随跳转、不重试、不接受关闭 TLS 校验。无 Cookie、令牌、认证、发码、钱包连接、用户记录查询或写入。只在内存中核对公开榜单。输出一行 JSON，省略响应、姓名、地址、代码、详细错误和原始请求头。
- 首页比对 HTML、CSP 内联脚本摘要与来源限制、安全响应头、7 份 JS 和 2 份 CSS，排查主动钱包请求标记。遇到网关插入脚本会分别计入 `unexpectedScriptSources` 和 `unexpectedInlineScripts`，停止后续请求，不加载未知脚本。任何首页字节差异均阻断验收。
- 旧路径 `/v4/?tab=wallet` 应以 308 指向同源 `/?tab=wallet`。退役的 `/api/wallet/`、`/agents/?publish=1`、`/sdk/v3.mjs` 和 `/mcp` 均应返回禁止缓存的 404。
- 仅访问 `/api/v4/discover/` 的 `preload` 和 `verification` 各一次。不请求全榜刷新、详情、交易、用户计划或定时任务。钱包日、周、月、全部和 Agent 7 天、30 天、90 天、1 年分别核对快照、时效、收益额与收益率的全量名次和显示顺序。复用客户端筛选及独立核算校验函数。
- 只接受四个钱包周期各自有效的 `VERIFIED` 快照进入独立榜。缺证、撤销或过期时，`expectedDisplay` 仅允许对应的官方参考、延迟参考或不可用。官方参考须标明“未经独立验证”。该字段描述预期降级，页面文案和实际切换仍需浏览器核验。

## 读报告

| 退出码 | outcome | 判断 |
| --- | --- | --- |
| 0 | PASS | 访客检查通过，八个参考榜均有效且新鲜，四个独立榜的两项排名均有合格数据。每项 100 个是目标，另看 `goalReached` |
| 1 | FAIL | 参数、本地基准、版本、安全策略、路由或数据校验失败。查看 `reason`、`fail` 和最后一步 `calls` |
| 2 | INCOMPLETE | 网络不可达、代理拒绝、超时、限流、服务不可用或覆盖不足。查看 `gaps`。未取得证据不能计为通过 |

`guest` 单独判断访客协议与参考榜。即使它为 PASS，独立结果处于 `PENDING`、`STALE`、`INVALID` 或 `INCOMPLETE` 时仍会报告 `VERIFIED_COVERAGE`，总结果不能通过。损坏的快照或带数据的伪降级会被标为 `REJECTED` 并失败。`calls[].ms` 是单次取样，不代表 P95 或页面交互耗时。

**钱包登录仍阻断。** 此命令仅检查匿名 HTTP 与静态内容，不执行页面脚本，不证明运行时首访无弹窗。浏览器模拟、真实登录接口、官方桌面扩展、iOS 和 Android 真机均须按[钱包验收单](../wallet-release-checklist.md)另行记录。[AUTH-01、AUTH-02](../BUGS.md) 未解除时停止连接和签名。任何退出码均不得作为钱包放行证据。

## 离线验证

```sh
node --import tsx --test tests/unit/public-acceptance.test.ts
```

单测使用本地合成响应，覆盖两种不同排名、错周期、摘要损坏、缺证降级、网关脚本、错误策略、响应超限和断网。

受信的本地 `npm run build:worker` 构建完成后，可重放五项基准检查和三段缓存恢复场景。此测试会执行 `dist/server/index.js` 和配套 `scripts/vps.mjs`，必须使用自行构建或已独立核对的产物、清单、源码和迁移。对照包须取对应源码版本。基准检查使用只读查询。恢复场景使用 `openStore` 建立单独的内存 SQLite，允许 Worker 正常写入测试缓存。所有上游输入均为合成数据，禁用外网。

```sh
node --import tsx tests/audit/public-acceptance.mjs --isolated
```

42 版与本地候选的基准检查中，空库退出 2，仅有八个参考榜退出 2，增加四期合成独立榜后退出 0，撤销月榜后退出 2 且仅月榜降级。这四次访客检查每次两条只读查询。另一次对已预热的八期逐一核对，前后共 12 条只读查询，8 期就绪、0 期更新，独立榜仍有缺口。

[恢复演练](../../tests/audit/recovery.cold.mjs)从空库启动，立即复查，再将时钟推进两小时。三段均取得八期，采集时点推进数依次为 0、0、8。首段没有旧值可比较。每段分别读取合成上游 148、0、148 次。测试脚本退出 0 表示预期均满足。没有生产写入、真实用户或公网测试。
