import { expect, test } from '@playwright/test'
import { localOrigin, probeWallet } from './wallet-failure-fixture'

process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
test.use({ trace: 'off', screenshot: 'off', video: 'off', serviceWorkers: 'block' })

for (const channel of [true, false]) {
  test(
    'sign-out without provider storage invalidates the other tab ' +
      (channel ? 'over BroadcastChannel' : 'on return to the foreground'),
    async ({ baseURL, page, context }) => {
      const origin = localOrigin(baseURL)
      await context.addInitScript(
        ({ origin, channel }) => {
          if (location.origin !== origin) return
          if (!channel) Object.defineProperty(window, 'BroadcastChannel', { value: undefined })
          const denied = () => {
            throw new DOMException('Wallet preferences unavailable', 'SecurityError')
          }
          // Simulate denied preferences without modifying the HttpOnly cookie.
          const { getItem, setItem, removeItem } = Storage.prototype
          const hint = 'predictx.wallet.provider.v1'
          Storage.prototype.getItem = function (key) {
            return key === hint ? denied() : getItem.call(this, key)
          }
          Storage.prototype.setItem = function (key, value) {
            if (key === hint) denied()
            setItem.call(this, key, value)
          }
          Storage.prototype.removeItem = function (key) {
            if (key === hint) denied()
            removeItem.call(this, key)
          }
        },
        { origin, channel },
      )
      const a = await probeWallet(page, baseURL, 'control')
      await a.start()
      await expect(a.trigger).toHaveAttribute('data-wallet-ready', 'true')
      await expect(a.formReady).toBeVisible()
      const other = await context.newPage()
      const b = await probeWallet(other, baseURL, 'control')
      await other.goto('./agents/?publish=1')
      await expect(b.trigger).toHaveAttribute('data-verified', 'true')
      await expect(b.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
      await expect(b.formLogin).toHaveCount(0)
      await expect(other.getByRole('button', { name: '核对已登录钱包', exact: true })).toBeVisible()
      await b.trigger.click()
      await b.dialog.getByRole('button', { name: '退出钱包登录', exact: true }).click()
      await expect(b.dialog).toBeHidden()
      await expect(b.trigger).not.toHaveAttribute('data-verified', 'true')
      if (!channel) await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect(a.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
      await expect(a.trigger).not.toHaveAttribute('data-verified', 'true')
      await expect(a.formLogin).toBeVisible()
      await a.check(1, 1)
      expect(a.api.logouts).toBe(0)
      expect(b.api).toMatchObject({ challenges: 0, verifies: 0, logouts: 1, unexpected: 0 })
      expect(await b.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
    },
  )
}

test('offline foreground checks detach the signer and recover the same session without signing', async ({
  page,
  baseURL,
}) => {
  const p = await probeWallet(page, baseURL, 'control')
  await p.start()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  let offline = true
  await page.route('**/api/wallet/', (r) =>
    offline && r.request().postDataJSON()?.action === 'session' ? r.abort() : r.fallback(),
  )
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(p.trigger).not.toHaveAttribute('data-verified', 'true')
  await expect(p.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  await expect(p.formLogin).toBeVisible()
  await p.trigger.click()
  await expect(
    p.dialog.locator('[data-stage="session_confirmed"][data-code="API_NETWORK"]'),
  ).toBeVisible()
  await expect(p.dialog.locator('.wallet-choice')).toHaveCount(0)
  offline = false
  await p.dialog.getByRole('button', { name: '重新检查会话' }).click()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  await expect(p.dialog.locator('.wallet-choice')).toHaveCount(0)
  await expect(p.dialog.getByRole('button', { name: '退出钱包登录' })).toBeVisible()
  // Radix deliberately hides the page from assistive tech while the
  // modal is open. Check the public form through its role after closing it.
  await p.dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(p.dialog).toBeHidden()
  await expect(p.formReady).toBeVisible()
  await p.check(1, 1)
  expect(p.api.logouts).toBe(0)
})

for (const [fault, description] of [
  ['connect-cancel', 'a plain 4001 on connection'],
  ['cancel', 'a plain 4001 on signing'],
  ['control', 'no signature callback'],
] as const) {
  test('a user can stop wallet actions after ' + description, async ({ page, baseURL }) => {
    const gate = Promise.withResolvers<void>()
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          async writeText(value: string) {
            document.documentElement.dataset.userReport = String(
              value.split('\n')[1] === 'USER_REPORTED_RISK' &&
                !/0x[0-9a-f]{8,}|PRIVATE_PROVIDER_TEXT|nonce:|wants you to sign|https?:/i.test(value),
            )
          },
        },
      })
    })
    const p = await probeWallet(page, baseURL, fault, gate.promise)
    try {
      await p.start()
      if (fault !== 'control') {
        await p.failure(fault === 'cancel' ? 'signature_requested' : 'account_request', 'USER_REJECTED')
        await expect(p.trigger).not.toHaveAttribute('data-blocked', 'true')
      } else {
        await expect.poll(async () => (await p.counts()).signs).toBe(1)
      }
      const stop = p.dialog.getByRole('button', { name: '钱包提示危险，停止本站钱包操作' })
      await expect(stop).toBeVisible()
      await stop.click()
      await expect(p.trigger).toHaveAttribute('data-blocked', 'true')
      await expect(p.dialog.locator('[data-code="SECURITY_RISK"][data-risk-source="user"]')).toBeVisible()
      await p.dialog.locator('.wallet-diagnostics summary').click()
      await p.dialog.getByRole('button', { name: '复制脱敏诊断' }).click()
      await expect(page.locator('html')).toHaveAttribute('data-user-report', 'true')
      await expect(
        p.dialog.locator('.wallet-choice,.wallet-continue,.wallet-resume,.wallet-transfer'),
      ).toHaveCount(0)
      if (fault !== 'control')
        await expect(p.dialog.locator('.wallet-diagnostics li[data-result="error"]')).toContainText(
          'USER_REJECTED',
        )
    } finally {
      gate.resolve()
    }
    if (fault === 'control') await expect.poll(async () => (await p.counts()).settled).toBe(1)
    const count = fault === 'connect-cancel' ? 0 : 1
    await p.check(count, 0, count)
    await page.reload()
    await expect(p.trigger).toHaveAttribute('data-blocked', 'true')
    expect(await p.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
    expect(p.api).toMatchObject({ challenges: count, verifies: 0, logouts: 0, unexpected: 0 })
  })
}

test('a security verdict survives reload when only session storage is available', async ({
  page,
  baseURL,
}) => {
  await page.addInitScript((origin) => {
    if (location.origin !== origin) return
    const { getItem, setItem } = Storage.prototype
    Storage.prototype.getItem = function (key) {
      if (key === 'predictx.wallet.risk.v1' && this === localStorage) throw new DOMException('Denied')
      return getItem.call(this, key)
    }
    Storage.prototype.setItem = function (key, value) {
      if (key === 'predictx.wallet.risk.v1' && this === localStorage) throw new DOMException('Denied')
      setItem.call(this, key, value)
    }
  }, localOrigin(baseURL))
  const p = await probeWallet(page, baseURL, 'connect-risk')
  await p.start()
  await expect(p.trigger).toHaveAttribute('data-blocked', 'true')
  expect(await page.evaluate(() => sessionStorage.getItem('predictx.wallet.risk.v1') === '1')).toBe(true)
  await page.reload()
  await expect(p.trigger).toHaveAttribute('data-blocked', 'true')
  expect(await p.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
  expect(p.api).toMatchObject({ challenges: 0, verifies: 0, logouts: 0, unexpected: 0 })
})

test('a different session after a lost verify body cannot recover the reviewed account', async ({
  page,
  baseURL,
}) => {
  const p = await probeWallet(page, baseURL, 'lost-verify')
  await page.route('**/api/wallet/', async (r) => {
    if (!p.api.verifies || r.request().postDataJSON()?.action !== 'session') return r.fallback()
    const response = await r.fetch({ maxRedirects: 0 })
    const { session } = await response.json()
    return r.fulfill({ response, json: { session: { ...session, address: p.wallet.secondAddress } } })
  })
  await p.start()
  await p.failure('signature_verified', 'API_NETWORK')
  await expect(p.trigger).toHaveAttribute('data-verified', 'true')
  await expect(p.dialog.locator('.wallet-recheck')).toHaveCount(0)
  await p.check(1, 1)
  expect(p.api.logouts).toBe(0)
})

test('a risk verdict during session restoration blocks every prompt but allows guarded logout', async ({
  page,
  baseURL,
}) => {
  const p = await probeWallet(page, baseURL, 'control')
  await p.start()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  await page.addInitScript((origin) => {
    if (location.origin !== origin) return
    window.addEventListener(
      'eip6963:announceProvider',
      (event) => {
        const { provider, info } = (event as CustomEvent).detail
        if (info?.rdns !== 'test.oddsflock.wallet') return
        const request = provider.request
        provider.request = async (input: { method: string }) => {
          if (input.method === 'eth_accounts')
            throw Object.assign(new Error('Security warning'), { code: 4001 })
          return request.call(provider, input)
        }
      },
      { capture: true },
    )
  }, localOrigin(baseURL))
  await page.reload()
  await expect(p.trigger).toHaveAttribute('data-blocked', 'true')
  await expect(p.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  await p.trigger.click()
  await expect(p.dialog.locator('[data-code="SECURITY_RISK"]')).toBeVisible()
  await expect(
    p.dialog.locator('.wallet-choice,.wallet-continue,.wallet-transfer,.wallet-recheck'),
  ).toHaveCount(0)
  await p.dialog.getByRole('button', { name: '退出钱包登录', exact: true }).click()
  await expect(p.dialog).toBeHidden()
  await expect(p.trigger).toHaveAttribute('data-blocked', 'true')
  expect(await p.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
  expect(p.api).toMatchObject({ challenges: 1, verifies: 1, logouts: 1, unexpected: 0 })
})
