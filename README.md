# PredictX

一个以事件为标的的中英文预测市场演示应用。使用 Next.js App Router、TypeScript、Tailwind CSS、shadcn/ui、Lucide、Recharts 和本地 Inter 字体。默认是无需密钥的浏览器演示，也提供可选 Supabase Auth、Edge Function 与 PostgreSQL 方案。

**仅使用虚拟积分。** 页面中的事件、价格、成交深度、示例交易和排名都是模拟数据，不构成真实报价。没有链上交易、托管、充值、提现、代币发行或真实支付。此版本不用于处理真实资产。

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

## 三分钟验收

1. 新浏览器进入首页时，演示账户 Nova 拥有 10,000 积分。按 `/` 聚焦搜索，用方向键选择结果，Enter 进入，Esc 关闭。可通过分类、排序和视图切换筛选 48 个市场。
2. 点击 YES 或 NO 可快捷下单。点击标题进入详情，鼠标或手指在曲线上查看历史点。多选项市场支持切换目标选项，NO 表示选中的选项不会赢。
3. 例如，报价 68¢ 时输入 68 积分，可得 100 份。确认后余额为 9,932。若仍按 68¢ 卖出 25 份，余额为 9,949。剩余 75 份若命中则总资产为 10,024，若未命中则为 9,949。实际数字取决于成交时的模拟报价。
4. 在「投资组合」刷新页面，查看持仓、盈亏、历史、已结算与收藏。点击总资产旁的眼睛图标可隐藏账户金额，刷新后仍会记住此选项。此设置只影响界面显示，导出的 CSV 和管理后台仍有完整记录。排行榜按 UTC 日、周一开周、月、历史和交易量切换。
5. 点击右上角头像打开菜单，可登录、注册、切换主题和语言。浏览器演示的注册账户从 10,000 积分单独起步。退出注册账户会回到演示账户。
6. 本地演示账户通过「头像 → 管理后台」管理市场。新建市场在首页「最新」中位于前列。设置结算结果前请核对持仓和预计赔付，确认后不可回滚。用户管理支持冻结与恢复交易和互动权限，冻结不阻碍正常结算。

## 界面截图

[查看完整截图手册](docs/PredictX-Preview.pdf)。以下截图由 Playwright 在桌面、平板和手机视口运行应用时生成。交易及行情均为演示。

[桌面首页](docs/home-1440.png) · [手机首页](docs/home-390.png) · [平板首页](docs/home-834.png) · [桌面详情](docs/market-1440.png) · [手机详情](docs/market-390.png) · [快捷交易](docs/quick-390.png) · [持仓及盈亏](docs/portfolio-1440.png) · [英文深色排行](docs/ranking-390.png)

## 项目结构

后续界面开发可参考 [PredictX 设计规范](DESIGN.md)。

| 位置 | 职责 |
| --- | --- |
| `src/app/` | 路由、布局与共享样式，包含首页、`/market/?id=bitcoin`、`/portfolio/`、`/rankings/`、`/admin/` |
| `src/components/` | 账户与会话、市场卡片、订单面板、交互式图表和通用控件 |
| `src/components/ui/` | 按项目主题适配的 shadcn/ui 源码 |
| `src/lib/local.ts` | IndexedDB 本地账户及事务 |
| `src/lib/gateway.ts` | 数据源选择、Supabase 客户端与未来行情、钱包接口 |
| `supabase/functions/_shared/` | 客户端和服务端共用的定价、下单、估值与数据定义 |
| `supabase/functions/market/` | 服务端身份校验与交易入口 |
| `supabase/migrations/` | PostgreSQL 表、约束、权限和原子 RPC |
| `public/markets/` | 随包分发的事件缩略图。来源和许可证见 [ASSETS.md](ASSETS.md) |
| `tests/` | 交易引擎、PGlite 数据库与 Playwright 浏览器测试 |

## 交易模型

- 行情随时间按种子生成，每分钟刷新报价。相同市场与时刻的订单使用相同报价。交易不会操纵下一笔价格，模拟深度和示例成交仅用于展示，不构成真实撮合。实时余额与持仓在事务成功后同步更新。
- 报价以整数分计，开市时为 1–99¢，YES 和 NO 合计 100¢。多选市场各选项的 YES 报价也合计 100¢。结算后正确份额为 100¢，其余为 0。
- 使用整数记录，每 1 积分分为 1,000,000 个最小单位，每份包含 10,000 个最小份额。买单输入积分，向下取到可购买的最小份额，只扣实际成本。卖单输入份额，按持仓平均成本比例核销，最后一笔核销全部剩余成本。无杠杆、做空或手续费。
- 未结算权益为可用余额与按当时报价计算的持仓价值之和。累计盈亏包括已实现与未实现部分。历史曲线按成交时间与当时报价重建，不会为新用户虚构资产增长。
- 截止后自动禁止下单。管理员可提前结算演示市场。每笔请求携带唯一键，写入时复查交易状态、报价、余额和持仓。已结算市场禁止再次结算，有用户成交后锁定初始概率、选项与规则。
- 日期按设备时区显示。带季末或月末的预置事件使用 UTC+8 日历生成。样例数据首次打开时生成，之后保留原始截止时间。

## 两种数据模式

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

各浏览器都会检查 8 组流程，包括市场检索与收藏、买入卖出和结算、图表与评论、创建及管理市场、账户与排行、金额隐藏、双标签重复提交，以及键盘和核心可访问性规则。双标签测试使用同一账户在两个页面各报单 6,800 积分并连续点击确认，要求只记一笔流水，两页余额均为 3,200 积分。

数据库测试使用 PGlite 运行实际 SQL 迁移和并发提交。函数可在 `supabase/functions/` 中用 `deno check --node-modules-dir=none market/index.ts` 检查。标准测试不需要云端密钥，也不代替真实 Supabase 环境的联调。

## 外部接口边界

`MarketDataProvider` 预留行情快照和订阅，`WalletConnector` 预留连接、签名和断开。两者均为 TypeScript 接口，当前不请求钱包权限。未来接入时应使用服务端可信报价与可审计的事件结果源，且将真实资产逻辑与模拟积分完全分开。
