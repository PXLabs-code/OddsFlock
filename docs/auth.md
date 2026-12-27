# PredictX 钱包身份与合约收藏

钱包签名只建立站点登录会话。合约操作仍由钱包逐笔确认，链上权限由合约校验。登录不会转出资产、签署代币授权、导入私钥或授予模拟管理员权限。旧的邮箱、游客与模拟交易账本保持独立。

## 运行方式

| 环境 | 地址与存储 | 使用范围 |
| --- | --- | --- |
| Next.js 本地开发及本机生产构建 | `localhost`、`127.0.0.1` 或 `[::1]`，进程内 SQLite | 只适用于单实例。开发进程内共享会话和收藏，重启进程或重新部署后清空。需要 Node.js 22.13 及以上版本。 |
| 公网 Worker | 精确 HTTPS 来源和独立 D1 数据库 | 同一钱包可以在其他设备登录后查看同链收藏。会话和收藏保存在服务端。 |
| 纯静态导出 | 仅 HTML 与静态资源 | 可读公开文档，登录和链上接口需要同源 Worker。 |

本地从项目根目录执行 `npm ci` 和 `npm run dev`，打开 <http://localhost:3000/>。本机生产模式使用 `npm run build` 和 `npm start`。服务端按 `src/web3/networks.ts` 校验链 ID。公网只接受 Base Vibenet（84538453）。本机另允许 Anvil（31337）登录供测试，交易页面始终绑定发布的 Vibenet 合约。当前签名验证支持 EOA 外部账户，未实现 ERC-1271 合约钱包和 ERC-6492 预部署账户。

新界面只允许签名登录。公开 Agent 查询与链上预演均无需会话，签名或广播必须由客户端钱包单独批准。保留的合约收藏接口只保存公开地址，对新交易界面的固定合约没有控制权。

公网使用以下流程。

1. 构建 Next.js 静态资源。Worker 从 `src/web3/auth/worker.ts` 导入 `handleWallet`，优先处理 `/api/wallet/`（部署在子路径时加上相同前缀），其余路由按站点配置返回资源。
2. 将 `drizzle/0000_wallet.sql` 作为初始迁移应用到 D1，数据库绑定命名为 `DB`。迁移只含建表和索引。上线后请新增迁移，保留已应用版本。开发环境和生产环境使用不同数据库。
3. 传递服务端固定值 `WALLET_ORIGIN`，例如 `https://predictx.example`。请填实际公开来源，不带路径、尾斜杠、查询或凭据。禁止直接把请求中的 Host 或转发头当作可信配置。若站点更换域名，须同时更新该值。
4. 网关必须将浏览器的同源 POST 路由到 Worker，保留请求 Origin、Cookie 和响应 Set-Cookie，禁用该路径所有缓存。跨源的独立 API 地址无法使用该登录协议。请在边缘配置每客户端请求频率和体积上限，禁止记录请求体、Cookie 和签名。

Worker 的标准接入方式如下。

```ts
import { handleWallet } from './src/web3/auth/worker'

if (new URL(request.url).pathname === '/api/wallet/') {
  return handleWallet(request, {
    DB: env.DB,
    WALLET_ORIGIN: env.WALLET_ORIGIN,
  })
}
```

## 接口约定

使用同源 `POST /api/wallet/`，请求和响应均是 JSON。客户端应保留浏览器 Cookie，使用 `credentials: 'same-origin'` 和 `cache: 'no-store'`，禁止在 URL、日志、浏览器持久存储中记录完整消息及签名。请求体最多 4096 字节，仅接受表中字段。会话对象含校验和地址 `address`、数字 `chainId` 和毫秒时间戳 `expiresAt`。

| action | 同级请求字段 | 成功响应 |
| --- | --- | --- |
| `challenge` | `address`、`chainId` | `{message}`，由服务端生成并暂存一次性挑战 |
| `verify` | 原文 `message`、65 字节签名 `signature`（0x 十六进制） | `{session}` 并轮换 Cookie |
| `session` | 无 | `{session}`，未登录或已过期时为 `{session:null}` |
| `logout` | 可选 `expected` | `{session:null}`，撤销当前会话或待验证挑战 |
| `saved` | 可选 `expected` | `{contracts}`，当前地址、来源和链的收藏，最新在前 |
| `save` | `contract`，非零、规范校验和格式的地址，可选 `expected` | `{contracts}`，重复保存维持原排序 |
| `remove` | `contract`，格式同上，可选 `expected` | `{contracts}`，重复移除不报错 |

浏览器标签页共享 Cookie。为防止旧页面操作其他标签中刚登录的账户，客户端执行 `logout`、`saved`、`save` 和 `remove` 时应携带该页面当前显示的会话快照 `expected`。直接传递先前返回的 `{address, chainId, expiresAt}`，保留校验和大小写及数字类型。服务端先以 Cookie 验证身份，再严格匹配这三个字段。只提供快照无法获取权限。任何一项不一致、缺少 Cookie、会话撤销或已过期时均返回 409，客户端应刷新登录状态，禁止自动重放旧操作。

携带 `expected` 的登出只在会话匹配时删除服务端记录。无论结果如何，响应均不写入 Set-Cookie，可防止迟到的响应覆盖另一标签页的新 Cookie。已被撤销的 Cookie 即使仍保存在浏览器也无法访问账户。为兼容旧版，不携带 `expected` 的请求依旧按当前 Cookie 执行，老版登出会立即清除 Cookie，无法识别旧标签页。

每个来源、账户和链组合最多可保存 12 个地址。收藏需要有效会话，用户和网络只能来自数据库里的登录记录。每次写入在 SQL 内重新检查会话且原子检查上限。收藏本身不能证明合约可信，连接与交易前还要单独验证目标链、地址及部署代码。退出仅撤销本浏览器的会话，收藏需通过 `remove` 主动删除。

错误格式为 `{error}`。客户端按下面的规则提示用户。

| HTTP | error | 处理建议 |
| --- | --- | --- |
| 400、405、413、415 | `invalid` | 检查动作、完整字段、数据长度和内容类型。不要修改待签名消息。 |
| 400 | `chain` | 切换到受支持的测试网。 |
| 401 | `expired` | 检查浏览器是否接受 Cookie，重新发起签名。 |
| 401 | `signature` | 核对当前钱包账户，使用支持的 EOA 签名，再申请一次新挑战。 |
| 403 | `origin` | 检查站点来源、请求 Host 和代理配置。 |
| 409 | `changedSession` | 当前 Cookie 与页面中的会话不一致。刷新页面状态后再由用户选择操作。 |
| 409 | `limit` | 达到 12 个收藏上限，先移除旧收藏。 |
| 429 | `rate` | 按 Retry-After 再试。 |
| 503 | `unavailable` | 检查后端配置和数据库迁移。 |

## 安全边界

- 服务端生成符合 [EIP-4361](https://eips.ethereum.org/EIPS/eip-4361) 的登录消息。必须由用户确认后以 `personal_sign` 签署完整 UTF-8 文本。服务端用既存记录重建原文，逐字节匹配域名、URI、链、地址、随机 nonce、声明、签发时间和有效期，再由 viem 验证 EIP-191 签名。无需链上 RPC 或资金。
- 一次性挑战有效期为 5 分钟，每次请求新挑战会撤销本浏览器旧会话。先用数据库条件更新抢占挑战，再验签，再次确认有效期和撤销状态后才激活新会话。两次并发提交只会有一次成功。挑战与会话密钥彼此独立，均用 Web Crypto 生成 256 位随机值，数据库只保存其 SHA-256 摘要。签名不写入数据库。
- 公网 Cookie 为 `__Host-px-wallet`，启用 Secure、HttpOnly、SameSite=Strict 和 Path=/。未指定 Domain，客户端脚本无法读取其值。仅本机 HTTP 使用独立端口名称的非 Secure Cookie。验证后的会话最长有效 8 小时，刷新页面不会延长。为区分同一毫秒签发的会话，数据库在 `wallet_limits` 中匿名保留已用的到期时间戳。遇到碰撞时按毫秒向前查找，最多缩短 999 毫秒，找不到可用值时拒绝签发。会话仅对签名确认过的来源与链生效。钱包网络、账户或连接变化时应退出，再重新签名。
- 每个来源和客户端每分钟最多 12 次挑战、20 次验签、60 次收藏写操作。计数键按分钟散列，数据库不存明文 IP。公网适配器依赖 Cloudflare 边缘重写的 CF-Connecting-IP，缺失时所有请求共享额度。有效期在读写时校验，下次成功发出挑战时清理过期记录。最后一批已过期记录会留到下次清理。面对高流量及恶意刷量时仍需网关独立限流和数据库保留策略。
- 这些验收覆盖了应用自身的身份与权限逻辑。上线前应独立审查客户端脚本完整性、钱包提供者来源、数据库授权和网关策略，生产环境需结合告警与审计日志，避免收集敏感值。

## 本地验收

```sh
node --import tsx tests/wallet-auth.test.ts
```

测试使用进程内新生成的临时 EOA 和 SQLite，不连接公链、不写私钥。包含签名验证、消息字段绑定、同时提交、过期边界、登出竞态、请求来源、错误处理、速率限制、跨设备收藏隔离、并发上限、过期页面的操作拒绝及相同毫秒重新登录。Worker 单元测试复用 SQLite 适配器，上线时还需验证实际 D1 迁移、同源 Cookie 与 HTTPS 路由。

浏览器回归测试可在本机 Next 服务启动后执行，默认端口为 3100。测试使用 EIP-6963 临时钱包，登录用实际 EOA 测试签名。钱包夹具仅连接回环地址，登录测试不会提交链上交易。

```sh
PX_URL=http://127.0.0.1:3100/ npx playwright test tests/signin.spec.ts --workers=1
```
