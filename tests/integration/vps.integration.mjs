import assert from 'node:assert/strict'
import { test } from 'node:test'
import { request } from 'node:http'
import { createServer as https } from 'node:https'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox, webkit } from '@playwright/test'
import { browserLaunch } from '../browser-launch.mjs'
import { createApp, openStore } from '../../scripts/vps.mjs'

const { origin } = JSON.parse(readFileSync('dist/release.json', 'utf8'))
const host = new URL(origin).host
for (const browserType of [chromium, firefox, webkit])
  test(
    browserType.name() + ' standalone HTTPS login via local reverse proxy and persistent SQLite',
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'oddsflock-test-'))
      const filename = join(dir, 'accounts.sqlite')
      const start = async () => {
        const { server } = await createApp({
          origin,
          filename,
          mailUrl: 'https://script.google.com/macros/s/test/exec',
          mailSecret: 'a'.repeat(64),
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        return server
      }
      let server, browser, proxy
      t.after(async () => {
        await browser?.close()
        proxy?.close()
        if (server?.listening) {
          server.close()
          await once(server, 'close')
        }
        rmSync(dir, { recursive: true, force: true })
      })
      browser = await browserType.launch(browserLaunch(browserType.name()))
      server = await start()
      const key = join(dir, 'test.key'),
        cert = join(dir, 'test.pem')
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
      // Real TLS transport lets both browser engines manage Secure cookies natively.
      let local
      proxy = https({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
        if (req.url.startsWith('/api/v4/')) return res.writeHead(503).end()
        const headers = { ...req.headers, host }
        if (headers.origin === local) headers.origin = origin
        const upstream = request(
          {
            hostname: '127.0.0.1',
            port: server.address().port,
            path: req.url,
            headers,
            method: req.method,
          },
          (r) => {
            res.writeHead(r.statusCode, r.headers)
            r.pipe(res)
          },
        )
        upstream.on('error', () => res.writeHead(503).end())
        req.pipe(upstream)
      })
      proxy.listen(0, '127.0.0.1')
      await once(proxy, 'listening')
      local = 'https://127.0.0.1:' + proxy.address().port
      let otp = '',
        recipient = ''
      t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (new URL(url).hostname !== 'script.google.com') throw Error('unexpected upstream')
        const payload = JSON.parse(JSON.parse(init.body).message)
        otp = payload.code
        recipient = payload.email
        return Response.json({ id: payload.id, ok: true })
      })
      const page = await browser.newPage({
        ignoreHTTPSErrors: true,
        viewport: { width: browserType === webkit ? 375 : 1440, height: 850 },
      })
      page.setDefaultTimeout(9000)
      await page.goto(local)
      const open = page.locator('.account-entry')
      await open.click()
      const email = page.getByLabel('邮箱地址')
      await email.fill('first@example.invalid')
      await email.fill('replace@example.invalid')
      await page.getByRole('button', { name: '发送验证码' }).click()
      await page.getByText(/验证码已发送/).waitFor()
      assert.equal(recipient, 'replace@example.invalid')
      const otpInput = page.getByLabel('邮箱验证码')
      await otpInput.fill(otp)
      const dialog = page.getByRole('dialog')
      assert.equal(await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false)
      await dialog.getByRole('button', { name: '登录 / 注册' }).click()
      await page.getByRole('button', { name: '我的账户' }).waitFor()
      const call = (body) =>
        page.evaluate(async (body) => {
          const r = await fetch('/api/paper/', {
            headers: { 'x-oddsflock': 'account', 'Content-Type': 'application/json' },
            method: body ? 'POST' : 'GET',
            body: JSON.stringify(body),
          })
          return r.json()
        }, body)
      const profile = await call()
      assert.equal(profile.status, 'active')
      assert.equal(
        (
          await call({
            sessionId: profile.sessionId,
            action: 'favorite',
            target: { name: 'Sample', source: 'wallet', address: '0x' + '1'.repeat(40) },
            enabled: true,
          })
        ).stars.length,
        1,
      )
      server.close()
      await once(server, 'close')
      server = await start()
      await page.reload()
      await page.getByRole('button', { name: '我的账户' }).click()
      assert.equal((await call()).stars.length, 1)
      await page.getByRole('button', { name: '退出登录' }).click()
      await page.getByRole('button', { name: '登录 / 注册' }).waitFor()
      assert.equal((await call()).status, 'anonymous')

      // Move only the test database past the resend cooldown, not the browser clock.
      const db = openStore(filename)
      try {
        await db.prepare('UPDATE paper_verification SET sent=sent-61').all()
      } finally {
        db.close()
      }
      await open.click()
      assert.equal(await email.inputValue(), '')
      await email.fill('replace@example.invalid')
      await page.getByRole('button', { name: '发送验证码' }).click()
      await page.getByText(/验证码已发送/).waitFor()
      const submit = dialog.getByRole('button', { name: '登录 / 注册' })
      await otpInput.fill(otp === '000000' ? '000001' : '000000')
      await submit.click()
      await dialog.getByText(/验证码无效/).waitFor()
      await otpInput.fill(otp)
      await submit.click()
      await page.getByRole('button', { name: '我的账户' }).waitFor()
      const restored = await call()
      assert.notEqual(restored.sessionId, profile.sessionId)
      assert.equal(restored.stars.length, 1)
      await page.getByRole('button', { name: '我的账户' }).click()
      await page.getByRole('button', { name: '退出登录' }).click()
      await page.getByRole('button', { name: '登录 / 注册' }).waitFor()
      assert.equal((await call()).status, 'anonymous')
    },
  )
