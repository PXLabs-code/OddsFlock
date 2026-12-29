# 本机开发与回归

Docker Desktop 使用 Linux 容器，Compose 需支持 watch 和 healthcheck 的 start_interval。宿主机只编辑文件和使用 Git。镜像使用 Node 24、npm 锁文件和独立的 D1 模拟器依赖。构建依赖和下载测试浏览器需要联网，测试容器本身断网。

## 本机预览

```sh
docker compose up --build --watch dev
docker compose ps
```

打开 [首页](http://127.0.0.1:3000/)。端口冲突时在本机 `.env` 设 `PX_DEV_PORT=3100` 并重启。Compose 将容器和宿主机端口保持一致，只发布到 127.0.0.1。不要覆盖 Next 的 hostname 或关闭同源检查。健康检查读取同源的提醒配置，不发邮件，也不请求上游。

HTTP 模式仅有本机模拟。测试邮箱、服务端账户和后台执行使用下述 qa 或[单机部署](vps.md)。构建上下文排除本机依赖、环境变量文件和个人数据。勿把密钥放入源码或 NEXT_PUBLIC 变量。公开任务脚本要求显式提供与构建相同的 `WALLET_ORIGIN`，开发与回归不启动 scheduler。

## 测试

```sh
docker compose run --rm --build check
docker compose run --rm --build qa
```

若组织代理会重新签发 TLS 证书，且普通构建报告证书链不受信任，可使用经过运维核定的公开根证书。将 `ODDSFLOCK_BUILD_CA` 指向仓库外的 PEM 文件，仅限公有证书，不能包含密钥。在需要时额外加载 [构建配置](../compose.build-ca.yaml)。

```sh
docker compose -f compose.yaml -f compose.build-ca.yaml run --rm --build check
docker compose -f compose.yaml -f compose.build-ca.yaml run --rm --build qa
```

BuildKit 只在安装 npm 依赖和 Playwright 浏览器的构建步骤中短暂挂载，运行时不配置此 CA。没有配置时沿用 Node 的默认信任链。此配置不关闭 TLS 验证，也不解决 CDN 拒绝访问，下载失败时仍须报告缺失的原版引擎测试。

| 命令 | 检查范围 |
| --- | --- |
| `npm run check` | 类型、规范和独立单元用例 |
| `npm run test:dev` | 开发服务器首屏、本机记录、来源校验 |
| `npm run build && npm run e2e` | 生产构建和 Chromium、Firefox、WebKit 的桌面及手机尺寸 |
| `npm run build:worker` | 静态导出、资源白名单、CSP、迁移摘要、Worker 大小 |
| `npm run test:worker` | 接口和资源、归档文件清单、防混包和篡改 |
| `npm run test:d1` | workerd 与 D1，模拟外部行情与邮件 |
| `npm run test:vps` | HTTPS 本机代理、独立会话、重启、旧库升级和完整性 |

后三项需要在同一容器中先构建 Worker。仅复测 VPS 时可运行 `docker compose run --rm --build qa sh -c "npm run build:worker && npm run test:vps"`。所有数据库均为临时测试库。测试不会发布站点。部分用例主动返回 302、429 和 503，按测试断言及退出码判断结果。

[上线前专项](../tests/audit/README.md)可用 `docker compose run --rm --build qa node tests/audit/run.mjs --isolated` 复跑。使用临时 SQLite、workerd 和 D1，启用跨库对照。使用虚拟时钟的故障测试与实际无人值守验收分开记录。

测试说明见[重构验收](incidents/project-cleanup.md)。浏览器尺寸模拟与真实设备分开记录。
