# 公开补采工具包

使用 Node.js 24.22 或更高版本。运行时只需 Node 内置模块。工具只处理固定事故窗口、对应的收益率周期以及本地公开证据，无需账户、令牌、钱包连接或签名。真实钱包登录仍阻断。

## 离线构建和核验

在已有锁定开发依赖的 OddsFlock 仓库根目录执行 `node scripts/reconciliation/build-read-kit.mjs`。构建使用本地 esbuild，在 `.px-lab/read-kit-*` 下创建全新目录，内嵌固定公开样本，并以禁用网络读取的方式检查空参数和空库结果。命令输出目录、源码摘要 `sourcePin` 和清单摘要 `manifestSha256`。只分发本次构建目录。不要分发整个 `.px-lab`。

从独立可信渠道获得 `manifestSha256`，在工具包目录内用下面的命令核验。将示例中的占位值替换为该摘要。核验失败时停止。清单的 `inputs` 列出源文件 SHA-256，`files` 列出运行文件和说明的 SHA-256。同一源码字节和编译器版本可离线重建并比较清单摘要。

```sh
node --input-type=module -e '
import {lstatSync,readFileSync} from "node:fs"
import {createHash} from "node:crypto"
const hash = b => createHash("sha256").update(b).digest("hex")
const raw = readFileSync("manifest.json")
if (hash(raw) !== process.argv[1]) throw Error("MANIFEST")
const {inputs,sourcePin,files} = JSON.parse(raw)
if (hash(JSON.stringify(inputs)) !== sourcePin) throw Error("SOURCE")
for (const [name, pin] of Object.entries(files))
  if (!lstatSync(name).isFile() || hash(readFileSync(name)) !== pin) throw Error(name)
console.log("OK")
' '替换为独立取得的清单摘要'
```

## 使用方式

在工具包外另建私有工作目录。下列命令中的 `KIT` 代表已核验的工具包路径。保持当前工作目录不变以便续采和回放。数据写入当前目录下的 `.px-lab/reconciliation/public.sqlite`，含原始响应和游标，勿公开。

| 命令                                                                        | 作用                                                                   |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `node KIT/capture.mjs status case1`                                         | 查看长窗口买入页进度，空库返回 NO_CAPTURE                              |
| `node KIT/capture.mjs replay case1`                                         | 零请求复核已存长窗口页                                                 |
| `node KIT/incident-activity.mjs replay case1`                               | 零请求复核短窗口买入观察                                               |
| `node KIT/incident-cash.mjs replay 收据摘要`                                | 用 64 位十六进制收据摘要回放现金观察                                   |
| `node KIT/incident-fills.mjs replay 收据摘要`                               | 同样按收据回放三笔成交回执                                             |
| `node KIT/site-activity-replay.mjs 页面目录 索引摘要`                       | 离线核验站点降序展示页，索引摘要为独立取得的 receipts.jsonl 的 SHA-256 |
| `node KIT/incident-references.mjs 月榜目录`                                 | 对照十二个内嵌的快照标识、写入时刻和过期时刻，校验历史月榜             |
| `node KIT/incident-windows.mjs 事故目录 事故索引摘要 整点目录 整点索引摘要` | 校验两条完整展示链和重叠时段的明细与重数，分别列出两端相差的 524 秒    |

### 站点证据重放

站点的三个命令均不联网。月榜文件使用原响应正文，文件名为快照标识加 `.json`。两份成交目录分别含 `receipts.jsonl` 和用各页原始字节 SHA-256 命名的 `.json`，摘要使用 64 个小写十六进制字符。不要用事后重新序列化的正文代替。只有摘要和报告时不能重放原页。请将原始响应和分页游标保留在私有工作目录内。

事故月为 UTC (2026-11-28 12:08:44, 2026-12-28 12:08:44]，收益率月为 UTC (2026-11-28 12:00:00, 2026-12-28 12:00:00]。单窗口工具只接受前者。双窗口退出码 0 表示重叠时段多重集匹配，2 表示不一致，1 表示输入无效或未到末页。整点窗口的买入准入检查使用内存适配器，正向顺序来自同一组展示数据的反转。无法证明官方原始双向分页、链上成交次数或归档未记录的个体排除原因。

仅 30 天买入补采会在两向保留所见的 31 字节 `0x03` 短条件编号及其重数，报告 `unsupportedConditionRows` 并要求人工复核。不得补齐或作为链上条件。金额与条件都异常时优先报告金额问题。严格账本与两分钟检查拒绝短编号。

仅在已获准联网且预算明确时使用 `fetch`。长、短窗口采集可将 `replay case1` 换成 `fetch case1 1`，30 天窗口单次预算 1–500 次，末尾 120 秒窗口 1–4 次。现金与成交回执命令可将 `replay 收据摘要` 换成 `fetch 1`，分别允许每个节点 1–48 次和 1–24 次，均有两个公开节点。保留返回的收据摘要。

遇到限流时按 `retryAt` 的 UTC 秒数等待。返回 `SOURCE_COOLDOWN` 表示本次没有发出请求。长短窗口按原名和新预算续采，现金和回执每次重新开始一轮。不要更名或换工作目录绕过等待。

退出码 0 仅代表该命令的局部核验完成。退出码 1 或 2 时按 JSON 的状态和原因核查。站点展示、公开复采和双节点一致均不能替代事故原件，也不能独自证明收益或登录安全。
