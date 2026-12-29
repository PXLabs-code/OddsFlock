// Run against a freshly built Worker. The only transport is a loopback HTTPS
// server. All accounts, verification messages and secrets are synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:https'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox, webkit } from '@playwright/test'
import { browserLaunch } from '../browser-launch.mjs'
import { openStore } from '../../scripts/vps.mjs'
import worker from '../../dist/server/index.js'

const { origin } = JSON.parse(readFileSync('dist/release.json', 'utf8'))
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const field = (scope, label) => scope.getByLabel(label, { exact: true })
const email = 'account@example.invalid'
const secret = () => randomBytes(32).toString('hex')

async function setup(t, engine) {
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-password-'))
  const db = openStore(':memory:')
  let browser, server
  t.after(async () => {
    await browser?.close()
    server?.close()
    server?.closeAllConnections()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const key = join(dir, 'test.key')
  const cert = join(dir, 'test.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  const env = {
    DB: db,
    ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/test/exec',
    ODDSFLOCK_MAIL_SECRET: secret(),
    ODDSFLOCK_PASSWORD_PEPPER: secret(),
  }
  const events = { posts: [], external: 0, failed: 0, profile: null }
  let otp = ''
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) !== env.ODDSFLOCK_MAIL_URL || init?.method !== 'POST') {
      events.external++
      throw Error('Unexpected upstream')
    }
    const message = JSON.parse(JSON.parse(init.body).message)
    if (message.email !== email) throw Error('Unexpected recipient')
    otp = message.code
    return Response.json({ ok: true, id: message.id })
  })
  let local
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    try {
      // The release origin is used only for the Worker's in-process origin check.
      const url = new URL(req.url, origin)
      if (url.pathname.startsWith('/api/v4/'))
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]')
      const headers = { ...req.headers, host: new URL(origin).host }
      if (headers.origin === local) headers.origin = origin
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      let operation = req.method
      if (body.length) {
        assert.equal(url.pathname, '/api/paper/')
        assert.equal(url.search, '')
        const input = JSON.parse(body.toString())
        operation = input.action
        events.posts.push(input.action)
        if (input.action === 'password-set')
          assert.deepEqual(Object.keys(input).sort(), ['action', 'password', 'sessionId'])
        if (input.action === 'password-login')
          assert.deepEqual(Object.keys(input).sort(), ['action', 'email', 'password'])
      }
      const reply = await worker.fetch(
        new Request(url, {
          method: req.method,
          headers,
          body: body.length ? body : undefined,
        }),
        env,
      )
      let bytes = Buffer.from(await reply.arrayBuffer())
      if (url.pathname === '/api/paper/' && req.method === 'GET' && events.profile) {
        const data = JSON.parse(bytes.toString())
        events.profile(data)
        bytes = Buffer.from(JSON.stringify(data))
      }
      if (url.pathname === '/api/paper/' && events.onReply)
        bytes = (await events.onReply(operation, reply.status)) ?? bytes
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(bytes)
    } catch {
      events.failed++
      res.writeHead(500).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  local = 'https://127.0.0.1:' + server.address().port
  browser = await engine.launch(browserLaunch(engine.name()))
  const context = await browser.newContext({
    viewport: { width: 320, height: 680 },
    serviceWorkers: 'block',
    ignoreHTTPSErrors: true,
  })
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === local) return route.continue()
    events.external++
    return route.abort()
  })
  await context.addInitScript(() => {
    const mark = () => sessionStorage.setItem('provider', 'accessed')
    Object.defineProperty(window, 'ethereum', { get: mark })
    window.addEventListener('eip6963:requestProvider', mark)
  })
  const open = async (clock = false) => {
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    if (clock) await page.clock.install()
    await page.goto(local + '/?account=1')
    await page.getByRole('dialog').waitFor()
    return page
  }
  const verify = async (page) => {
    const dialog = page.getByRole('dialog')
    await field(dialog, '邮箱地址').fill(email)
    await button(dialog, '发送验证码').click()
    await dialog.getByText(/验证码已发送/).waitFor()
    await field(dialog, '邮箱验证码').fill(otp)
    await button(dialog, '登录 / 注册').click()
    await button(page, '我的账户').waitFor()
    await dialog.waitFor({ state: 'hidden' })
  }
  return { db, env, events, open, verify }
}

async function fits(dialog) {
  assert.equal(await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
}
async function passwordFields(dialog, password, confirmation = password) {
  await field(dialog, '新密码').fill(password)
  await field(dialog, '确认新密码').fill(confirmation)
}

for (const engine of [chromium, firefox, webkit]) {
  test(
    engine.name() + ' OTP setup, session rotation, password login without mail and recovery',
    async (t) => {
      const { db, env, events, open, verify } = await setup(t, engine)
      const page = await open()
      const dialog = page.getByRole('dialog')
      await field(dialog, '邮箱验证码').waitFor()
      await fits(dialog)
      assert.deepEqual(events.posts, [])
      await verify(page)
      await page
        .locator('.login-notice')
        .filter({ hasText: /我的账户/ })
        .waitFor()
      await button(page, '我的账户').click()
      const save = button(dialog, '设置密码')
      await save.waitFor()
      await fits(dialog)
      // The 15-character passphrase contains a surrogate pair, an NFC combining
      // sequence and two significant spaces. Neither end may be silently trimmed.
      const password = ' ' + randomBytes(5).toString('hex') + 'e\u0301🦢字 '
      for (const invalid of [
        '🦢'.repeat(14),
        'z'.repeat(13) + 'e\u0301',
        ' '.repeat(15),
        '字'.repeat(129),
      ]) {
        await passwordFields(dialog, invalid)
        assert.equal(await save.isDisabled(), true)
      }
      await passwordFields(dialog, '🦢'.repeat(128))
      assert.equal(await save.isEnabled(), true)
      await passwordFields(dialog, password, password + 'x')
      await dialog.getByText(/两次输入的密码不一致/).waitFor()
      assert.equal(await save.isDisabled(), true)
      await passwordFields(dialog, password, password.normalize('NFC'))
      assert.equal(await save.isEnabled(), true)

      const peer = await open()
      const previous = peer.getByRole('dialog')
      await field(previous, '新密码').fill(secret())
      await save.click()
      await page
        .locator('.login-notice')
        .filter({ hasText: /密码已更新/ })
        .waitFor()
      await previous.waitFor({ state: 'hidden' })
      await button(peer, '我的账户').waitFor()
      assert.equal(await peer.locator('input[type=password]').count(), 0)
      assert.deepEqual(events.posts, ['send', 'verify', 'password-set'])
      const savedNothing = await page.evaluate((value) => {
        const stored = JSON.stringify([localStorage, sessionStorage])
        return (
          !stored.includes(value) &&
          !stored.includes(value.normalize('NFC')) &&
          !sessionStorage.getItem('provider')
        )
      }, password)
      assert.equal(savedNothing, true)

      const mailUrl = env.ODDSFLOCK_MAIL_URL
      delete env.ODDSFLOCK_MAIL_URL
      await button(page, '我的账户').click()
      await dialog.getByText(/已设置密码/).waitFor()
      assert.equal(await dialog.locator('input[type=password]').count(), 0)
      await button(dialog, '退出登录').click()
      await button(page, '登录 / 注册').click()
      await dialog.getByText(/邮件服务尚未配置/).waitFor()
      assert.equal(await button(dialog, '发送验证码').isDisabled(), true)
      await button(dialog, '密码登录').click()
      await field(dialog, '邮箱地址').fill(email)
      const current = field(dialog, '密码')
      await current.fill(password.trim())
      await button(dialog, '登录').click()
      await dialog.getByRole('alert').waitFor()
      assert.equal((await current.inputValue()).length, 0)
      await fits(dialog)
      await current.fill(password.normalize('NFC'))
      await button(dialog, '登录').click()
      await page
        .locator('.login-notice')
        .filter({ hasText: /密码登录成功/ })
        .waitFor()
      await button(peer, '我的账户').waitFor()

      env.ODDSFLOCK_MAIL_URL = mailUrl
      await db.prepare('UPDATE paper_verification SET sent=sent-61').all()
      await button(page, '我的账户').click()
      await button(dialog, '退出登录').click()
      await button(page, '登录 / 注册').click()
      await button(dialog, '密码登录').click()
      await field(dialog, '邮箱地址').fill(email)
      await current.fill(secret())
      await button(dialog, '忘记密码？').click()
      await dialog.getByText(/5 分钟内在「我的账户」重设密码/).waitFor()
      assert.equal((await field(dialog, '邮箱地址').inputValue()) === email, true)
      assert.equal(await dialog.locator('input[type=password]').count(), 0)
      await verify(page)
      await button(page, '我的账户').click()
      await passwordFields(dialog, secret())
      await button(dialog, '重设密码').click()
      await page
        .locator('.login-notice')
        .filter({ hasText: /密码已更新/ })
        .waitFor()
      assert.deepEqual(events.posts, [
        'send',
        'verify',
        'password-set',
        'logout',
        'password-login',
        'password-login',
        'logout',
        'send',
        'verify',
        'password-set',
      ])
      assert.equal(events.external, 0)
      assert.equal(events.failed, 0)
    },
  )
}

test('lost password and logout receipts retire both private views before GET without replaying a POST', async (t) => {
  const { open, verify, events } = await setup(t, chromium)
  const page = await open()
  await verify(page)
  await button(page, '我的账户').click()
  const dialog = page.getByRole('dialog')
  await passwordFields(dialog, secret())
  const peer = await open()
  const previous = peer.getByRole('dialog')
  await field(previous, '新密码').fill(secret())

  async function interrupt(action, label) {
    const release = Promise.withResolvers()
    let committed = false
    events.onReply = async (operation, status) => {
      if (operation === action && status === 200) {
        committed = true
        // Preserve the Worker's Set-Cookie and corrupt only its acknowledgement.
        return Buffer.from(action === 'password-set' ? '{' : '{}')
      }
      if (committed && operation === 'GET') await release.promise
    }
    const confirming = (tab) =>
      tab.waitForRequest(
        (req) => committed && req.method() === 'GET' && new URL(req.url()).pathname === '/api/paper/',
      )
    try {
      await Promise.all([confirming(page), confirming(peer), button(dialog, label).click()])
      await dialog.getByText('正在读取账户…').waitFor()
      await previous.waitFor({ state: 'hidden' })
      for (const tab of [page, peer]) {
        assert.equal(await button(tab, '我的账户').count(), 0)
        assert.equal(await tab.locator('input[type=password]').count(), 0)
      }
    } finally {
      events.onReply = null
      release.resolve()
    }
  }

  await interrupt('password-set', '设置密码')
  await dialog.getByText(/已设置密码/).waitFor()
  await dialog
    .getByRole('alert')
    .filter({ hasText: /密码更新结果未确认/ })
    .waitFor()
  assert.equal(await page.locator('.login-notice').count(), 0)
  await button(peer, '我的账户').click()
  await previous.getByText(/已设置密码/).waitFor()
  await interrupt('logout', '退出登录')
  await dialog.waitFor({ state: 'hidden' })
  for (const tab of [page, peer]) await button(tab, '登录 / 注册').waitFor()
  assert.deepEqual(events.posts, ['send', 'verify', 'password-set', 'logout'])
  assert.equal(events.external, 0)
  assert.equal(events.failed, 0)
})

test('legacy capability, short setup window and managed-account UI stay closed to password edits', async (t) => {
  const { env, open, verify, events } = await setup(t, chromium)
  const pepper = env.ODDSFLOCK_PASSWORD_PEPPER
  delete env.ODDSFLOCK_PASSWORD_PEPPER
  const legacy = await open()
  await field(legacy, '邮箱验证码').waitFor()
  assert.equal(await button(legacy, '密码登录').count(), 0)
  await legacy.close()
  env.ODDSFLOCK_PASSWORD_PEPPER = pepper
  // Shorten only the rendered grant. The real server enforces its own deadline.
  events.profile = (data) => {
    if (data.status === 'active') data.passwordSetupUntil = data.asOf + 10
  }
  const page = await open(true)
  await verify(page)
  await button(page, '我的账户').click()
  const dialog = page.getByRole('dialog')
  await passwordFields(dialog, secret())
  await page.clock.fastForward(11000)
  await dialog.getByText(/先退出并使用邮箱验证码/).waitFor()
  assert.equal(await dialog.locator('input[type=password]').count(), 0)
  await page.close()
  events.profile = (data) => {
    if (data.status === 'active') data.managedTest = true
  }
  const managed = await open()
  await managed.getByText(/测试账户由管理员维护/).waitFor()
  assert.equal(await managed.locator('input[type=password]').count(), 0)
  assert.deepEqual(events.posts, ['send', 'verify'])
  assert.equal(events.external, 0)
  assert.equal(events.failed, 0)
})
