# OddsFlock 单机 VPS 部署与账户迁移

首页通过邮箱验证码注册和登录。启用独立密钥后也可使用密码登录。服务端自行核验验证码、签发会话并保存模拟账户。运行时不需要 ChatGPT 账户、Sites SDK 或平台身份头。沿用 [Google Apps Script 发信](google-mail.md)时，只有运营方需要配置 Google 发件账户。访客可输入自己的收件邮箱。

## 构建

使用 Linux、Node.js 24 和 npm，在项目根目录构建。示例域名需替换为你控制的域名。将完整的 HTTPS 来源写入构建，不带路径或末尾斜线。不要给前端构建环境传入发信密钥。

```sh
npm ci
WALLET_ORIGIN=https://app.example.com npm run build:worker
```

保留以下相对路径，发布到服务器的 `/opt/oddsflock`。网页已打包到服务程序内。只通过反向代理访问应用，不公开文件目录。

- `dist/server/index.js`
- `dist/release.json`
- `dist/drizzle/`，包括 SQL 和 `meta/_journal.json`
- [scripts/vps.mjs](../scripts/vps.mjs)

保留一次构建生成的整套产物，独立留存可信构建收据和原始摘要。启动前校验当前启动脚本、Worker、迁移清单、各迁移文件的 SHA-256 和 Worker 编译来源。混用版本、迁移超前或文件与收据不符会中止。收据随包一同被替换时，本地一致性检查无法证明其来源。部署时还须核对独立保留的摘要。Web 进程对程序目录应只有读权限。

更换域名时重新构建。历史变量名 `WALLET_ORIGIN` 同时用于接口来源检查。VPS 不提供钱包登录或签名入口。所有环境都禁止借迁站绕过尚未解除的钱包安全告警。

## 公开内容压缩

本地集成候选的 VPS 启动器对首页、指定静态资源、无 Cookie 的公开核算榜和核算明细按 `Accept-Encoding` 权重协商。权重相同时优先 Brotli，再选 gzip。会话、授权、设置 Cookie 及禁止转换的响应不参与公开压缩。保留上游缓存约束和 `Vary: Accept-Encoding`。反向代理应保留这些响应头，避免再压缩已编码的内容。

每次请求先由 Worker 检查当前版本及撤销状态。压缩结果只按原始内容摘要和编码复用，进程内至多 24 项，原文超过 1,000,000 字节时不留存。检查 [协商、重新验证及撤销用例](../tests/audit/public-compression.audit.mjs)和[本地性能结果](incidents/2026-12-29-reconciliation-ops.md)。本项只影响 VPS 进程，Sites 的外层编码由托管平台决定。

## 运行

为应用建立独立的非特权系统用户 `oddsflock`，只授予读取程序和写入 `/var/lib/oddsflock` 的权限。在服务器保存 `/etc/oddsflock.env`，限制为 root 可读。用实际部署值替换下列示例。正式站单独设置发信脚本和密钥，密钥为 64 位小写十六进制。若开放注册，脚本属性不要设置测试邮箱名单。

```ini
WALLET_ORIGIN=https://app.example.com
ODDSFLOCK_DB=/var/lib/oddsflock/accounts.sqlite
PORT=3210
ODDSFLOCK_MAIL_URL=https://script.google.com/macros/s/DEPLOYMENT_ID/exec
ODDSFLOCK_MAIL_SECRET=REPLACE_WITH_SCRIPT_SECRET
ODDSFLOCK_MAIL_DAILY_LIMIT=95
```

全站验证码容量与[发件账户额度](google-mail.md#容量配置)一起核定。仅在启用订阅提醒时，另配置 `ODDSFLOCK_ALERT_CODES`，每个凭证为独立随机的 32 至 128 位 URL 安全字符，以英文逗号分隔。修改服务端配置后重启生效。勿把凭证写入 URL、日志或客户端构建。

在 `/etc/systemd/system/oddsflock.service` 配置一个实例。按实际环境调整 Node 24 的路径。

```ini
[Unit]
Description=OddsFlock
After=network-online.target

[Service]
Type=simple
User=oddsflock
WorkingDirectory=/opt/oddsflock
EnvironmentFile=/etc/oddsflock.env
StateDirectory=oddsflock
StateDirectoryMode=0700
ExecStart=/usr/bin/node scripts/vps.mjs
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

将域名指向 VPS。确保 Caddy 能为该域名获得有效证书。示例假定 Caddy 是直接接收访客请求的唯一代理。保留原始 Host 与 Origin，由代理覆盖客户端的 X-Real-IP，供限流使用。不要缓存账户接口，不记录请求体、Cookie 或验证码。

```caddyfile
app.example.com {
    reverse_proxy 127.0.0.1:3210 {
        header_up X-Real-IP {remote_host}
    }
}
```

新库直接运行 `systemctl daemon-reload` 和 `systemctl enable --now oddsflock`，再加载 Caddy 配置。迁移旧数据时先完成下一节。Node 仅监听本机，启动自动执行未应用的迁移，已执行的 SQL 摘要变化时中止。VPS 进程每 5 秒检查一次，到期才处理。前一请求未完成时跳过本次检查，启动服务后立即检查一次。另行运行 `paper-clock.mjs` 或 `refresh-discovery.mjs` 时必须显式提供同一 `WALLET_ORIGIN`，避免重复调度。公开时钟的 204 仅表示接受唤醒，处理失败或存在延误时服务端会记录汇总。不要让多个进程在网络盘上共享此 SQLite 文件。

## 可选密码登录

在仅服务用户可读的运行环境中配置 `ODDSFLOCK_PASSWORD_PEPPER`，使用独立的 32 字节安全随机数的小写十六进制表示。不要复用发信密钥，不注入构建，不写入仓库。所有服务实例须使用相同值，单独加密备份，避免直接替换。密钥丢失时旧密码将无法校验，用户需通过邮箱验证码重新设置。未配置时隐藏入口，保留验证码流程。VPS 不开放专用测试名额。

## 保留已有账户

**旧版三表样例仅适用于无密码、无专用账号的历史库。** 新版迁移前应在隔离副本核对 `paper_passwords`、`paper_test_accounts` 行数。任一非空时，禁止只执行下面的三表复制。完整备份需覆盖 0007、新的自增序号及全部关联表。通过[备份恢复检查](reconciliation/README.md)后，独立核对密码密钥的可恢复性，再切换。跨域迁移应撤销旧会话与设密授权，过期测试账户不得重新入队。

如仅需要全新正式环境，可跳过数据迁移。调试站与 VPS 默认各自存储，切换域名不会同步数据库。

1. 在切换前确认有权限导出源数据，并先在隔离环境试迁移。在原站暂停账户写入、定时任务和后台扫描，等待在途任务结束。用获授权的数据库导出或逐表读取方式取得同一时点的账户、收藏和流水。校验行数及唯一性。不要把导出内容上传到仓库、前端或聊天。
2. 在目标机预建只有服务用户可访问的数据库目录，以服务用户从 `/opt/oddsflock` 执行初始化。保留构建里全部迁移文件。

```sh
node --input-type=module -e "import {openStore} from './scripts/vps.mjs'; openStore('/var/lib/oddsflock/accounts.sqlite').close()"
```

3. 下面的示例假定源表已安全还原为同结构的临时 SQLite 库，目标库为空。用 SQLite 命令行的 `-bail` 模式执行，遇错立即中止。保留原 `owner`、`email_tag`、策略进度、账户版本和历史编号。清零后台任务租约。不要迁移验证码、会话或限流表。

```sql
PRAGMA foreign_keys=ON;
ATTACH DATABASE '/var/lib/oddsflock/source.sqlite' AS src;
BEGIN IMMEDIATE;
INSERT INTO main.paper_accounts
  (owner,email_tag,created,revision,portfolio,batch_id,due,lease,failures)
  SELECT owner,email_tag,created,revision,portfolio,batch_id,due,0,failures
  FROM src.paper_accounts;
INSERT INTO main.paper_favorites(owner,target,profile,created)
  SELECT owner,target,profile,created FROM src.paper_favorites;
INSERT INTO main.paper_history(id,owner,recorded,entries)
  SELECT id,owner,recorded,entries FROM src.paper_history;
COMMIT;
PRAGMA foreign_key_check;
PRAGMA integrity_check;
DETACH DATABASE src;
```

4. 确认外键检查无输出，完整性检查为 `ok`，三表行数及账户快照与源库一致。加密保存备份，限制临时库的访问。启动新站后，用户在新域名重新验证原邮箱。账户按去除首尾空白并转小写的邮箱摘要匹配，不复用旧域名 Cookie。旧浏览器离线数据不会自动导入。
5. 通过 HTTPS 检查游客登录框为空、首次注册、退出、同邮箱重登、收藏和历史恢复，以及服务重启后的持久化。核对新站的发信配额、定时检查和日志。验证完成前保持旧站停止写入。若需回退，先冻结新写入并对账，避免覆盖切换后新增的记录。

## 运维和测试

使用 SQLite 在线备份或停机后一致备份，运行中不要只复制主库而漏掉 WAL。定期做还原演练。恢复备份时在接入流量前清除旧会话、设密授权和未核销验证码。发信不可用时，验证码注册、登录和重设密码都会受阻。已设密码的账户在密码功能与密钥均正常时仍可用密码登录。正式流量超过 Gmail 配额时需要替换服务端投递模块或增加发信能力。

同一时点的一致迁移和恢复历史快照有不同风险。历史快照可能重新带回换密前的校验值，也可能缺少专用账户的停止记录。恢复历史快照时先保持密码入口与后台处理关闭，核实快照之后的换密、撤销、到期和停用情况。不能确认密码记录最新时，旧校验值不可重新启用。应先让受影响用户重新验邮并设置新密码，或补回可信的最新记录。保留原始备份作为证据，不在唯一备份上修改。

本地有 OpenSSL、Playwright Chromium、Firefox 和 WebKit 时，构建后运行 `npm run test:vps`。测试使用回环 HTTPS、临时 SQLite 和模拟邮件，不发送真实邮件。HTTP 本机预览使用离线模式。

## 离线账本核对

在获授权的隔离环境中对一致的 SQLite 备份运行[只读对账工具](../scripts/reconcile-paper.mjs)。禁止用网页下载的数据库或把用户数据带入仓库。使用 Node 24 执行以下命令，文件路径换成该环境内的备份。

```sh
node scripts/reconcile-paper.mjs --read-only /secure/backup.sqlite
```

工具在只读事务内核查完整性、外键、账户平衡、成交身份重复、持仓份额、成本分摊、现金和已实现损益。对含对应跟单份额的新流水，还检查实际卖出没有超过原成交比例。仅输出汇总。先按迁移前的授权统计核对账户数和流水总量，空库本身也可以内部一致。退出 0 只代表库内核对通过。退出 1 表示发现差异或旧流水证据不足，退出 2 表示无法完成检查。`legacy` 需要人工复核，工具不会补写成交、推测原持仓或覆盖历史。旧账恢复或纠偏前先保留原库和可回退副本。
