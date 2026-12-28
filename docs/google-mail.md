# OddsFlock 登录与注册邮件

当前公开站用于开发调试。推荐使用独立测试 Gmail。脚本以部署者身份发信，收件人能看到该 Gmail 地址。个人账户目前的 Apps Script 邮件额度为每天 100 个收件人，所有同账号脚本共享额度，重发也会占用。见 [Google 配额](https://developers.google.com/apps-script/guides/services/quotas)和 [MailApp](https://developers.google.com/apps-script/reference/mail/mail-app)。

## 首次启用

1. 用发信账号打开 [Apps Script](https://script.google.com/home)，创建独立项目，把 [Code.gs](../scripts/google-mail/Code.gs) 全文粘贴到默认文件，替换示例并保存。不要把此项目分享给其他编辑者。
2. 选择并运行一次 `setupMail`，核对脚本及 Google 发送邮件权限。它只检查配额并创建随机密钥，不发测试邮件。脚本不需要读取收件箱。若出现风险告警或权限与预期不符，请停止授权并检查项目。
3. 在[项目设置的脚本属性](https://developers.google.com/apps-script/guides/properties)中可找到 `ODDSFLOCK_MAIL_SECRET`。调试时建议另加 `ODDSFLOCK_TEST_EMAILS`，填允许接收的登录邮箱，多个地址用英文逗号分隔。省略白名单后访客均可向自己填写的有效邮箱请求验证码。
4. 选择「部署」→「新建部署」→「Web 应用」，执行身份选「我」，访问权限选「任何人」，复制以 `/exec` 结尾的部署地址。若组织不允许匿名调用，当前接入无法使用，请遵守组织管理策略。详见 [Google Web 应用](https://developers.google.com/apps-script/guides/web)。脚本只处理签名有效、时间在两分钟内、请求标识未使用且收件人符合规则的注册请求。公开端点仍可能被无效请求消耗执行配额。
5. 在服务器端环境变量设置 `ODDSFLOCK_MAIL_URL` 为该部署地址，并把第 3 步密钥直接复制到加密变量 `ODDSFLOCK_MAIL_SECRET`。勿粘贴到聊天、代码、浏览器控制台或前端变量。Sites 需要重新部署才生效。更新脚本时编辑原部署，选择新版本再部署。
6. 回到公开站，输入允许接收的邮箱地址，点击「发送验证码」。验证真实收件、输入错误码、正确注册、退出重登。点击按钮后才发信。验证码 10 分钟有效，同一账号 60 秒内一次，每天最多 10 次，每个验证码最多试 5 次。服务端以首次预留为起点计 24 小时，默认全站共 95 次发信机会，按邮箱的日限额按 UTC 日期计算。发送失败或未拿到正确回执时该验证码失效。确认 Apps Script 执行记录、邮箱额度及站点配置后再试。

## 容量配置

服务端可选变量 `ODDSFLOCK_MAIL_DAILY_LIMIT` 接受 1 至 1500 的十进制整数，留空为 95。无效配置会关闭新验证码申请。提高配置前核对[实际发件账户配额](https://developers.google.com/apps-script/guides/services/quotas)，为其他用途和失败请求保留余量。重发、注册和登录共用预算。邮件交接失败也消耗预留次数。全站已满时返回 429 和距离窗口结束的 `Retry-After` 秒数，因额度被拒的重发不会废掉仍有效的旧码。

## 部署边界

- [站点发信模块](../src/services/email/mail.ts)只使用服务端 Web Crypto 和 fetch。脚本只返回请求编号和处理结果，服务器仅对 Google 指定的[内容回执](https://developers.google.com/apps-script/guides/content)发起不带请求体的 GET，不向登录页面或第三方转发验证码。
- 邮件服务无须 Gmail 密码。更换密钥会使未完成的验证码失效。密钥泄露时停用部署、轮换两端密钥并复核配额。停用邮件时移除站点配置并重新部署。已有会话在过期或退出前仍可继续使用，暂停发信期间不能注册或重新登录。
- VPS 上可复用发信模块和 Apps Script，也可以替换为自己的邮件投递服务。系统使用独立的邮箱验证码和数据库会话，忽略平台身份头。迁移时保留账户、收藏和交易历史，重新验证邮箱。开发与正式环境请使用独立脚本和密钥，见 [VPS 部署](vps.md)。
