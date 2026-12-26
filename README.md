# PredictX

中英文预测市场，含模拟交易台和可独立使用的 EVM 测试网交易台。使用 Next.js App Router、TypeScript、Tailwind CSS、shadcn/ui、Lucide、Recharts、viem 和 Solidity。

[链上市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/) · [7 笔测试网回执](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/) · [模拟市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/) · [安全复核](docs/security.md)

| 入口 | 数据和身份 | 交易方式 |
| --- | --- | --- |
| `/` | 48 个模拟市场，默认 IndexedDB，可选 Supabase | 支持游客、邮箱账号、模拟积分和演示管理员 |
| `/web3/` | 从公开 RPC 读取合约，写入需连接外部账户钱包、签署 SIWE 并确认每笔交易 | 预设 Tempo Moderato 测试网，使用合约内独立 PX 账本 |
| `/web3/receipts/` | 独立实验账户的公开交易、事件、区块及历史状态 | 免登录、只读核验，可导出 JSON |

**只使用测试积分和测试网手续费。** PX 不能转移、充值、提现或兑换。模拟账户、钱包身份和不同合约的积分互相独立。测试网络可能清空。本项目尚未接受独立第三方安全审计，请勿使用真实资产、向合约地址转币或输入助记词和私钥。

## 在手机和电脑上操作

1. 在普通浏览器打开[测试网回执](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/receipts/)，选择买入或卖出行，核对交易哈希、区块、Gas、份额和余额。只有实时核验通过后才能下载 JSON。节点无法连接时会显示带区块号的历史存档。数据校验出现冲突时停止展示核对结果。
2. 在手机的 EVM 钱包内置浏览器打开[链上市场](https://predictx-sim-26381.bubblymyrtle512.chatgpt.site/web3/)，或在电脑浏览器使用钱包扩展。普通浏览器可以浏览价格、用曲线试算并填入订单。未检测到钱包时可复制网址，HTTPS 页面提供 MetaMask 打开入口，电脑端也可扫描网址二维码。扫码只打开网页，签名与登录在扫码设备完成。
3. 选用独立测试钱包，选择 Tempo Moderato（链 ID 42431），确认钱包展示的域名、地址、网络和登录消息。登录不收手续费。支持 EIP-6963 和 EIP-1193 注入式钱包的 EOA 账户。当前没有 WalletConnect 中继或智能合约钱包验签。
4. 首次在「测试币」申请测试网手续费，再在市场合约领取一次 10,000 PX。每份命中结算 1 PX，每份未命中结算 0 PX。买卖均按整数份额下单。核对方向、滑点、成交上限或下限与截止时间，再在钱包确认。
5. 「我的持仓」可卖出、到期后领取结算。公开轮次截止后任何地址可触发判定并开启下一轮。自定义市场由该合约部署者判定，超时后每份可按 0.50 PX 作废结算。点击合约地址可以检查代码、收藏、导入同版本实例或部署独立合约。
6. 「交易记录 → 本机提交」按钱包和网络显示本机最近 60 笔请求，未确认时可重新查回执。换设备后登录同一地址并选择同一合约，在「链上记录」按区块查询领分、成交和兑付事件并导出 CSV。公开数据包含交易地址。余额隐藏仅影响页面，在链上仍可查到。

## 启动

使用 Node.js 22.13+ 和 npm，已在 Node.js 24 下验证。请在项目根目录执行以下命令。

```sh
npm ci
npm run dev
```

访问 <http://localhost:3000/>。若端口已被其他项目占用，可用 `npm run dev -- --port 3100`。账户注册需要浏览器提供 Web Crypto，请在 localhost 或 HTTPS 下使用。

以下命令可启动生产模式。

```sh
npm run build
npm start -- --port 3100
```

静态导出使用 `npm run build:static`（POSIX shell），产物位于 `out/`。该构建设置了 `PX_EXPORT=1`。Windows 可先在终端设置该环境变量再运行 `npm run build`。静态产物可由支持目录索引的 HTTPS 站点托管，保留所有 `_next` 和路由目录及其文本文件。切回 Next.js 服务器前再执行一次默认生产构建。无需在浏览器端执行任何数据库初始化脚本。

如果挂载在已有站点的 `/predictx/` 子路径，可用以下命令生成应用。将生成的 `out/` 目录内的文件复制到 Web 根目录下的 `predictx/`，保留子目录结构和尾斜线。预览是静态文件的独立副本，修改工程后需要重新构建再同步。

```sh
NEXT_PUBLIC_BASE_PATH=/predictx npm run build:static
```

**钱包登录部署约束**　`next dev` 和 `next start` 仅在本机提供进程内 SQLite 会话，重启后清空。静态托管支持模拟交易和链上只读功能，公网签名登录使用下文同源 Worker 与 D1。

## 三分钟验收模拟市场

1. 新浏览器进入首页时，演示账户 Nova 拥有 10,000 积分。按 `/` 聚焦搜索，用方向键选择结果，Enter 进入，Esc 关闭。可通过分类、排序和视图切换筛选 48 个市场。
2. 点击 YES 或 NO 可快捷下单。点击标题进入详情，鼠标或手指在曲线上查看历史点。多选项市场支持切换目标选项，NO 表示选中的选项不会赢。
3. 例如，报价 68¢ 时输入 68 积分，可得 100 份。确认后余额为 9,932。若仍按 68¢ 卖出 25 份，余额为 9,949。剩余 75 份若命中则总资产为 10,024，若未命中则为 9,949。实际数字取决于成交时的模拟报价。
4. 在「投资组合」刷新页面，查看持仓、盈亏、历史、已结算与收藏。点击总资产旁的眼睛图标可隐藏账户金额，刷新后仍会记住此选项。此设置只影响界面显示，导出的 CSV 和管理后台仍有完整记录。排行榜按 UTC 日、周一开周、月、历史和交易量切换。
5. 点击右上角头像打开菜单，可登录、注册、切换主题和语言。浏览器演示的注册账户从 10,000 积分单独起步。退出注册账户会回到演示账户。
6. 本地演示账户通过「头像 → 管理后台」管理市场。新建市场在首页「最新」中位于前列。设置结算结果前请核对持仓和预计赔付，确认后不可回滚。用户管理支持冻结与恢复交易和互动权限，冻结不阻碍正常结算。

## 界面截图

[手机操作与回执指南 PDF](docs/PredictX-Web3.pdf) · [链上市场 · 桌面](docs/web3-1440.png) · [链上市场 · 手机](docs/web3-390.png) · [回执 · 桌面](docs/receipts-1440.png) · [回执 · 手机](docs/receipts-390.png)

[查看模拟市场截图手册](docs/PredictX-Preview.pdf)。以下截图由 Playwright 在桌面、平板和手机视口运行应用时生成。交易及行情均为演示。

[桌面首页](docs/home-1440.png) · [手机首页](docs/home-390.png) · [平板首页](docs/home-834.png) · [桌面详情](docs/market-1440.png) · [手机详情](docs/market-390.png) · [快捷交易](docs/quick-390.png) · [持仓及盈亏](docs/portfolio-1440.png) · [英文深色排行](docs/ranking-390.png)

## 项目结构

后续界面开发可参考 [PredictX 设计规范](DESIGN.md)。

| 位置 | 职责 |
| --- | --- |
| `src/app/` | 路由、布局与共享样式，包含首页、`/market/?id=bitcoin`、`/portfolio/`、`/rankings/`、`/admin/` |
| `src/components/` | 账户与会话、市场卡片、订单面板、交互式图表和通用控件 |
| `src/components/ui/` | 按项目主题适配的 shadcn/ui 源码 |
| `src/lib/local.ts` | IndexedDB 本地账户及事务 |
| `src/lib/gateway.ts` | 模拟交易数据源、Supabase 与后续行情接口 |
| `src/app/web3/`、`src/components/onchain/` | 测试网市场、交易确认、价格曲线、持仓、双来源活动和回执页 |
| `src/components/wallet.tsx`、`src/web3/client.ts` | 钱包发现、网络选择、登录和会话校验 |
| `src/web3/auth/`、`drizzle/`、`worker/` | 同源钱包 API、单次挑战、D1 迁移与静态站点 Worker |
| `src/web3/chain.ts`、`pricing.ts`、`activity.ts` | 固定区块查询、合约报价复算、提交、事件与回执校验 |
| `contracts/PredictXTestnet.sol`、`scripts/` | 合约、匹配编译、验收、打包与实验脚本 |
| `supabase/functions/_shared/` | 客户端和服务端共用的定价、下单、估值与数据定义 |
| `supabase/functions/market/` | 服务端身份校验与交易入口 |
| `supabase/migrations/` | PostgreSQL 表、约束、权限和原子 RPC |
| `public/markets/` | 随包分发的事件缩略图。来源和许可证见 [ASSETS.md](ASSETS.md) |
| `tests/` | 交易引擎、PGlite 数据库与 Playwright 浏览器测试 |

## 模拟交易模型

- 行情随时间按种子生成，每分钟刷新报价。相同市场与时刻的订单使用相同报价。交易不会操纵下一笔价格，模拟深度和示例成交仅用于展示，不构成真实撮合。实时余额与持仓在事务成功后同步更新。
- 报价以整数分计，开市时为 1–99¢，YES 和 NO 合计 100¢。多选市场各选项的 YES 报价也合计 100¢。结算后正确份额为 100¢，其余为 0。
- 使用整数记录，每 1 积分分为 1,000,000 个最小单位，每份包含 10,000 个最小份额。买单输入积分，向下取到可购买的最小份额，只扣实际成本。卖单输入份额，按持仓平均成本比例核销，最后一笔核销全部剩余成本。无杠杆、做空或手续费。
- 未结算权益为可用余额与按当时报价计算的持仓价值之和。累计盈亏包括已实现与未实现部分。历史曲线按成交时间与当时报价重建，不会为新用户虚构资产增长。
- 截止后自动禁止下单。管理员可提前结算演示市场。每笔请求携带唯一键，写入时复查交易状态、报价、余额和持仓。已结算市场禁止再次结算，有用户成交后锁定初始概率、选项与规则。
- 日期按设备时区显示。带季末或月末的预置事件使用 UTC+8 日历生成。样例数据首次打开时生成，之后保留原始截止时间。

## 模拟账本的两种存储方式

**默认本地演示**不需要环境变量，也不依赖外部网络获取字体、图片或报价。IndexedDB 数据库 `predictx-v1` 保存在当前浏览器及来源内，本地会话选择、语言和主题保存在 localStorage。刷新、关闭再打开或多标签页可继续使用。切换设备、域名或端口不会共享本地记录。清除站点数据会删除本地交易记录，请先导出所需流水。仅使用测试邮箱和独立测试密码。本地登录用于区分演示用户，不能用于安全隔离。不要在共享浏览器内保存敏感数据。

**Supabase 模式**适合小规模跨设备演示。必须同时配置 Auth、数据库和函数。密钥不完整时会显示错误，不会再启动一套空的本地数据。部署步骤如下。

1. 创建 Supabase 项目。在 Authentication 中启用匿名登录和邮箱密码登录。按实际域名配置 Site URL、回调和邮箱确认。匿名身份不保证跨设备恢复，请使用注册账户跨设备登录。
2. 在空白项目中执行 `supabase/migrations/202612260001_exchange.sql`。可用 SQL Editor，或使用以下已登录的 Supabase CLI 命令。

```sh
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase db push
npx supabase functions deploy market
```

3. 函数入口在任何读写前用 `auth.getUser(jwt)` 校验访问令牌，故配置在函数内验证身份，适配较新的签名密钥。函数使用 Supabase 提供的服务端 `SUPABASE_URL` 和 `SUPABASE_SERVICE_ROLE_KEY`。绝不能将服务端密钥写入客户端或 `NEXT_PUBLIC_*`。
4. 复制 `.env.example` 为 `.env.local`，填写 `NEXT_PUBLIC_SUPABASE_URL`、`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`。重启开发服务器或重新构建。匿名首页第一次读取会初始化样例市场。已有本地账户不会自动上传。
5. 用正常邮箱注册管理员，确认邮箱。在平台管理权限下设置该用户的 `app_metadata.role` 为 `admin`，再重新登录。可在 Supabase SQL Editor 使用以下语句，替换为自己的 Auth UUID。不要向用户可自行编辑的 user_metadata 授权。

```sql
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
where id = 'YOUR_AUTH_UUID'::uuid and is_anonymous is false;
```

6. 在两个不同浏览器中使用相同注册账户，核对买入、刷新与结算。在云模式下，本人的操作即时返回，其他端的数据在页面聚焦和约 30 秒轮询时刷新。

服务端使用私有 `px` schema、独立账户和持仓表、追加式流水、结算唯一索引及版本号条件提交。读写 RPC 只允许 service_role。一次并发冲突会基于新状态重新计算，连续冲突会要求重试。为简化首版，RPC 在服务端读取完整演示快照，持仓变更时整体替换持仓表。请在大规模上线前改为分市场增量读取和行级事务，补充限流、审计、风控、内容审核和生产级图片存储。

## Vercel

导入本目录作为项目根目录，选择 Next.js，Node.js 24，构建命令 `npm run build`，保留默认产物设置。Vercel 原生部署不设置 `PX_EXPORT` 或 `NEXT_PUBLIC_BASE_PATH`。默认使用本地演示。需要共享数据时先部署 Supabase，给目标环境配置上述两个公开变量，再重新部署。域名变化后更新 Supabase 回调地址。

Vercel 部署可独立运行模拟市场和链上只读页。要开放签名登录，请在同一域名下提供受信任且持久化的 `/api/wallet/` 实现，或直接使用下方已验证的 Worker 方案。生产环境不会自动启用本机 SQLite 后端。

## 公网部署与 D1

当前公开站点使用 Next 静态资源、同源 Worker 和 D1。构建时不要配置 Supabase 或子目录前缀。以下为 POSIX shell 示例，先把来源改成自己已有的 HTTPS 站点，不带路径或末尾斜线。

```sh
export WALLET_ORIGIN=https://your-own-domain.example
npm run build:worker
npm run test:worker
```

- 将 `dist/server/index.js` 作为模块 Worker，绑定 D1 名称 `DB`。在独立数据库先按 `drizzle/meta/_journal.json` 应用未执行的迁移。不要修改已应用的 `0000_wallet.sql`。正式环境按[钱包服务说明](docs/auth.md)核对域名与安全响应头。
- 如使用现有 Sites 项目，再设置 `SITE_PROJECT_ID`，执行 `npm run package:site`。该命令只生成 `dist/site.tar`，不发布。归档根目录包含 `drizzle/` 和 `.openai/hosting.json`，运行时入口为 `dist/server/index.js`。仅有打包器内的 SQL 文件无法让部署服务发现迁移。
- 发布后先匿名访问三个入口，再用新测试地址验证签名、刷新、收藏、移除、退出。静态资源可访问不能证明数据库或钱包登录可用。
- [D1 本地集成测试](tests/d1.integration.ts)文件头列出临时安装 Miniflare 的步骤。定义 `PX_D1_TOOLS` 后运行 `npm run test:d1`，只使用全新临时数据库。

## 自动化验证

```sh
npm run check
npx playwright install chromium
npm run build
npm start -- --port 3100
```

另一个终端内执行 `npm run e2e`。已有系统 Chromium 时会优先使用 `/usr/bin/chromium`，也可以指定 `CHROMIUM_PATH`。浏览器基准地址可用 `PX_URL` 覆盖，默认 `http://localhost:3100/`。设置 `PX_SHOTS` 可输出关键页面截图。应在**本地模式的隔离测试环境**运行浏览器测试，它会创建演示账户并执行结算。

可选的跨浏览器套件会增加 WebKit 的 iPhone 13 和 iPad Pro 11 模拟参数，以及 Firefox 桌面视口。浏览器模拟能覆盖布局与主要交互，真机软键盘和特定系统版本的行为仍需在对应设备验证。请在已安装 Playwright 主机依赖的环境运行。

```sh
npx playwright install webkit firefox
PX_ALL_BROWSERS=1 npm run e2e
```

原有模拟市场套件检查 8 组流程，包括市场检索与收藏、买入卖出和结算、图表与评论、创建及管理市场、账户与排行、金额隐藏、双标签重复提交，以及键盘和核心可访问性规则。双标签测试使用同一账户在两个页面各报单 6,800 积分并连续点击确认，要求只记一笔流水，两页余额均为 3,200 积分。

数据库测试使用 PGlite 运行实际 SQL 迁移和并发提交。函数可在 `supabase/functions/` 中用 `deno check --node-modules-dir=none market/index.ts` 检查。标准测试不需要云端密钥，也不代替真实 Supabase 环境的联调。

## Web3 验收

`npm run check` 包含类型、静态检查、合约发布字节码重建、数据库与交易引擎、SIWE、报价、独立 Anvil 节点、活动日志、测试网脚本约束及离线回执。不会访问公链或广播交易。打开单独的终端启动回环 Anvil，再运行写入浏览器测试。

```sh
# 终端一，需已启动本机 3100 端口的应用
npm run anvil
# 终端二，测试只操作 127.0.0.1:8545 的一次性节点
PX_URL=http://127.0.0.1:3100/ npm run e2e:web3
```

测试会推进本地 Anvil 的出块时间。不要连接共享开发节点。钱包登录测试用 `npm run e2e:wallet`，相同本机来源一分钟最多 12 次签名挑战。以下联网命令仅执行公开读取或模拟，无需钱包和私钥。

```sh
npm run testnet:verify
npm run testnet:receipts
npm run testnet:simulate -- base-sepolia
npm run testnet:simulate -- sepolia
PX_URL=http://127.0.0.1:3100/ npm run e2e:proof
```

详细说明见[实验记录](docs/testnet.md)、[合约说明](docs/contract.md)、[钱包身份](docs/auth.md)与[内部安全复核](docs/security.md)。`MarketDataProvider` 是模拟市场将来对接外部行情的接口。测试网价格直接来自合约储备和 `quote`，不读取模拟市场的价格或判定结果。
