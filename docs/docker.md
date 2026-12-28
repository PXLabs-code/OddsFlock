# 在 Windows 和 macOS 上开发 OddsFlock

[本机首页](discovery.md)展示双榜和模拟跟单，须能访问 Polymarket 与 Olas。免费功能不需要任何凭证。可用服务端环境变量 `ODDSFLOCK_ALERT_CODES` 启用钱包提醒，变更后重新创建开发容器。不要将订阅码写入源码、镜像或公开日志。

日常开发使用 Docker Desktop 的 Linux 容器和 Git。Windows 可在 PowerShell 或 WSL 中使用，macOS 可在终端中使用。两边使用同一份 [Compose 配置](../compose.yaml)和[开发镜像](../Dockerfile.dev)。无需在宿主机安装 Node、Python、Anvil、Playwright 或数据库。

## 第一次启动

启动 Docker Desktop，确认 `docker version` 显示 Linux 服务端，`docker compose version` 可用。使用较新的 Docker Desktop，建议 Engine 28 及以上和支持 `sync+restart` 的 Compose。未安装时参考 [Windows 安装说明](https://docs.docker.com/desktop/setup/install/windows-install/)或 [Mac 安装说明](https://docs.docker.com/desktop/setup/install/mac-install/)。

已有仓库直接进入仓库根目录。新设备先使用有仓库读取权限的 GitHub 账号克隆。

```sh
git clone https://github.com/PXLabs-code/OddsFlock.git
cd OddsFlock
docker compose up --build --watch
```

打开 [http://127.0.0.1:3000/](http://127.0.0.1:3000/)。终端保持运行，修改宿主机上的源文件。`Ctrl+C` 停止服务，`docker compose down` 移除本项目的容器和默认网络。无需复制 `.env`，不要放入私钥、助记词或生产凭据。使用无个人钱包的浏览器配置。

如需后台运行，执行 `docker compose up -d --build --wait`。查看状态用 `docker compose ps`，查看日志用 `docker compose logs -f dev`。后台启动不会自动监听文件。继续编辑时另开终端执行 `docker compose watch --no-up dev`。跨机器或分支切换后先重新执行带 `--build` 的启动命令。

## 复测

| 要做的事 | 从仓库根目录运行 |
| --- | --- |
| 确认服务响应及只读策略 | `docker compose exec -T dev node docker/health.mjs` |
| 快速验证钱包逻辑 | `docker compose run --rm --build check npm run test:wallet` |
| 完整项目检查，含合约编译、SDK、Python 和隔离链 | `docker compose run --rm --build check` |
| 钱包专项，含 Worker、离线 D1、五个浏览器配置和开发页 | `docker compose run --rm --build qa` |
| 单独验证开发模式的 Chromium 登录 | `docker compose run --rm --build qa ./node_modules/.bin/playwright test --config scripts/docker-dev.config.ts` |
| 仅生成常规 Next 生产构建供测试 | `docker compose run --rm --build check npm run build` |
| 查看当前发布阻断 | `docker compose run --rm --build check npm run check:wallet-release` |

构建阶段需要下载公开镜像、Debian 软件包、npm 依赖，首次构建 `qa` 还要下载 Playwright 浏览器。`check` 和 `qa` 的运行网络为 `none`，只使用容器自己的回环接口。每次运行有独立的 SQLite 和构建目录，结束后自动删除。测试之间有重叠，不要把通过数简单相加。命令失败时检查首个失败套件，禁止通过重试、删用例或放松钱包校验取得通过。

`check:wallet-release` 当前应返回 `BLOCKED`。临时容器没有正式包或人工签核记录。要审核获准的候选材料，请单独遵循[发布验收单](wallet-release-checklist.md)。保护开启的官方扩展与移动真机尚未验收，禁止在被标记的来源连接或签名。

## 端口和停签演练

端口冲突时，在项目根目录已忽略的 `.env` 中只设置需要的选项，已有文件请保留原内容。环境变量优先于文件。以下组合把站点改到 [http://127.0.0.1:3100/](http://127.0.0.1:3100/) 并启用只读演练。

```dotenv
PX_DEV_PORT=3100
WALLET_READ_ONLY=1
```

改完后重新执行 `docker compose up --build --watch`。使用未占用的 1024–65535 端口。主机和容器端口保持一致，浏览器会话、签名域和 Host 校验使用同一来源。切换端口或在 `localhost` 与 `127.0.0.1` 间切换不会沿用原登录。删除上述演练设置并重建可回到本机默认模式。非回环来源始终保持只读。

## 跨平台约定

- 使用同一多架构 Node 24 Debian 镜像摘要，由 Docker 按主机选择 `linux/amd64` 或 `linux/arm64`。Apple Silicon 不需要指定 x86 平台。依赖由 `npm ci` 按仓库锁文件在目标平台安装，D1 模拟器有[独立锁文件](../docker/d1/package-lock.json)。更新镜像时应核对两种架构并重新测试。
- 源码和配置从宿主机单向同步。`src` 等目录由 Next 热更新，`packages`、`scripts` 和主要开发配置变动会重启服务并重新生成 SDK。修改应用依赖清单会重建。修改 Docker、Compose 或其他未列入监听规则的文件后重新执行带 `--build` 的命令。详见 [Compose Watch](https://docs.docker.com/compose/how-tos/file-watch/)。
- 容器使用普通用户，无宿主机根目录挂载。`.git`、本地 QA 资料、隐藏凭据、`node_modules`、`.next`、`public/sdk` 和 `.px-lab` 不从主机复制。容器中生成的文件不会回写到工作树。需要保存的改动在宿主机编辑并用 Git 同步。切勿将密钥放在源码、静态资源或文档中。
- [换行规则](../.gitattributes)固定文本为 LF，保护 Solidity 元数据、脚本和 SDK 摘要。旧 Windows 副本若有 CRLF，先保留未提交修改，再从最新主线克隆到新目录验证。可用 `git ls-files --eol -- contracts src/eth packages/python docker` 查看。不要覆盖未提交工作或更改全局 Git 设置。
- 开发服务只向宿主机发布 IPv4 回环端口。不要去掉端口配置中的 `127.0.0.1`，也不要把 `0.0.0.0` 加入钱包白名单。Next 在容器中沿用其默认监听方式。`allowedDevOrigins` 仅为开发资源补充精确的 IPv4 回环主机。连接方式参考 [Docker 端口发布](https://docs.docker.com/engine/network/port-publishing/)和 [Next.js 开发来源配置](https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins)。
- 启动时生成公开 SDK。服务重启会清空进程内 SQLite 身份、收藏和本地测试记录。普通开发页的行情仍可能访问外部只读数据源。回归测试使用隔离钱包和本机链，无需资金。

## 故障定位

| 现象 | 检查方法 |
| --- | --- |
| 页面可见但钱包按钮一直不可用 | 先检查 `docker compose ps` 和健康命令，再看浏览器 `/_next/hmr`。会话 HTTP 200 和热更新连接成功都需要验证。使用固定的本机回环地址。 |
| 登录接口返回 403 | 核对 Host、端口、页面来源、`WALLET_READ_ONLY` 和启动命令。不要跳过来源校验。 |
| 修改代码后没有变化 | 确认正在运行 Watch，查看终端是否显示同步。重新构建以包含离线期间的更新。Windows 与 WSL 不要各自运行一套监听器。 |
| 依赖或 CPU 架构不匹配 | 确认 Docker 运行 Linux 容器，未设置冲突的 `DOCKER_DEFAULT_PLATFORM`。运行 `docker compose build --no-cache dev`，随后正常启动。无需清除其他项目的缓存或卷。 |
| 网络受限或下载失败 | 检查 Docker Desktop 的代理、证书与软件源访问。不要关闭 TLS 验证。安装浏览器只影响 `qa` 镜像。 |

本配置用于开发和本机验收。推送 Git 分支不会在这里发布容器镜像、部署网站、修改公开钱包策略或启动 V3.2 任务。

## 2026-12-27 本机迁移复核

代码提交 `0c1db21`。Windows 上的 Docker Desktop 使用 Linux 引擎 29.2.1 和 Compose 5.1.0。两种架构使用同一 Node 24.24.0、npm 11.21.3、Python 3.11.2 和 Anvil 1.7.1。验收只用隔离身份。

| 环境 | 复核结果 |
| --- | --- |
| 干净 Git 副本 | 421 个文本文件均为 LF，8 个二进制文件保持原样。镜像普通用户 UID 1000。未包含主机凭据、依赖目录、个人 QA 材料或编译缓存。 |
| `check`，Linux AMD64 | 通过 TypeScript、ESLint、三组合约编译校验，34 组 Node 测试合计 334 项通过，Python 21 项通过。 |
| `qa`，Linux AMD64 | 干净副本的构建 `xkO3nKjgAxGxwuNfF6C8f`。钱包单元测试 96/96。Worker、归档、D1、产物浏览器合计 12/12。桌面、移动、iPhone、iPad、Firefox 五种配置各 72/72，合计 360/360。开发模式另通过 12/12。零失败、零跳过。 |
| Windows 浏览器访问容器 | 开发页故障修复后 12/12。自定义端口 `33127` 验证只读降级。另用临时 React 组件验证文字自动更新并保留交互状态。复现步骤见 [DEV-01 至 DEV-03](BUGS.md)。 |
| Linux ARM64，Windows 上仿真 | 两个镜像均能构建，4 个 SDK 与 AMD64 输出逐字节一致。钱包 96/96、Python 21/21、Agent API 和只读 RPC 12/12。首页与同源会话返回 200，跨源会话返回 403，Anvil 版本和 D1 内存查询正常。 |
| ARM64 浏览器启动探针 | Firefox 和 WebKit 成功渲染本地静态文本。Chromium 在打开空白页时退出，未能在仿真下运行完整浏览器套件。见 [DEV-04](BUGS.md#dev-04--arm64-仿真中-chromium-子进程退出)。 |

结果按运行范围分开记录，包含重复覆盖。原生 macOS 的文件监听、性能和浏览器体验未实测。真实 MetaMask 安全验收仍阻断，见[人工验收单](wallet-release-checklist.md)。

### 新 Mac 的首次复核

1. 在干净的 `main` 副本运行首次启动命令。在第二个终端执行 `docker compose ps` 和 `docker compose exec -T dev node -p "process.arch"`。服务应为 `healthy`。Apple Silicon 应显示 `arm64`，Intel 应显示 `x64`。
2. 在无个人钱包的浏览器配置中打开本机地址。检查首页和钱包入口可交互。在宿主机临时修改一处可见文案，确认自动更新，再手动还原该处文案。用 `git status --short` 确认没有残留修改。
3. 依次执行上表的 `check` 和 `qa`，记录提交号、系统架构、Docker 版本及分组结果。只记录脱敏错误。若 Chromium 启动失败，保留环境信息和第一条错误，不跳过失败用例。
