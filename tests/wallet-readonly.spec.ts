import { expect, test } from '@playwright/test'
import { localOrigin } from './wallet-failure-fixture'
import { setupWallet } from './wallet-fixture'

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' })

test.beforeEach(async ({ baseURL, context }) => {
  const origin = localOrigin(baseURL)
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin || (url.pathname.startsWith('/api/') && url.pathname !== '/api/wallet/'))
      return route.abort()
    return route.fallback()
  })
})

test('read-only Next service refuses old clients, including direct forecast publication', async ({
  request,
  baseURL,
}) => {
  const origin = localOrigin(baseURL)
  const post = (path: string, data: object) =>
    request.post(origin + path, { headers: { Origin: origin }, data, maxRedirects: 0 })
  const status = await post('/api/wallet/', { action: 'session' })
  expect(status.status()).toBe(200)
  expect(await status.json()).toEqual({ readOnly: true, session: null, logoutSession: null })
  for (const action of ['challenge', 'verify', 'saved', 'save', 'remove']) {
    const r = await post('/api/wallet/', { action })
    expect(r.status()).toBe(403)
    expect((await r.json()).error).toBe('readOnly')
    expect(r.headers()['cache-control']).toContain('no-store')
    expect(!r.headers()['set-cookie']).toBe(true)
  }
  for (const path of ['/api/v31/forecasts', '/api/v31/forecasts/']) {
    const r = await post(path, {})
    expect(r.status()).toBe(403)
    expect((await r.json()).error.code).toBe('WALLET_READ_ONLY')
  }
  expect((await post('/api/wallet/', { action: 'logout' })).status()).toBe(200)
  const directory = await request.get(origin + '/api/v31/', { maxRedirects: 0 })
  expect(directory.status()).toBe(200)
  expect((await directory.json()).publicForecast.readOnly).toBe(true)
})

for (const paths of [
  ['./markets/', './agents/?publish=1', './delegate/', './positions/'],
  ['./eth/', './portfolio/', './en/agents/?publish=1', './en/positions/'],
]) {
  test('direct visits stay read-only across ' + paths.join(' '), async ({ page }) => {
    const wallet = await setupWallet(page)
    const actions = new Set<string>()
    page.on('request', (req) => {
      if (req.url().endsWith('/api/wallet/')) actions.add(req.postDataJSON().action)
    })
    await page.addInitScript(() => {
      window.addEventListener('eip6963:requestProvider', () => sessionStorage.setItem('discovery', '1'))
    })
    for (const path of paths) {
      await page.goto(path)
      const trigger = page.locator('.ax-head .top-wallet')
      await expect(trigger).toHaveAttribute('data-blocked', 'true')
      await expect(trigger).not.toHaveAttribute('data-wallet-ready', 'true')
      if (path !== './markets/' && path !== './eth/')
        await expect(page.locator('[data-wallet-paused]').first()).toBeVisible()
      await expect(
        page.getByRole('button', { name: /登录|Connect wallet|Sign in|Sign and publish|签名并公开/ }),
      ).toHaveCount(0)
      await trigger.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog.locator('[data-code="READ_ONLY"]')).toBeVisible()
      await expect(
        dialog.locator(
          '.wallet-choice,.wallet-continue,.wallet-resume,.wallet-transfer,select,a[href*="metamask.io/dapp"]',
        ),
      ).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      expect(await page.evaluate(() => sessionStorage.getItem('discovery'))).toBeNull()
    }
    expect([...actions]).toEqual(['session'])
    expect(wallet.calls).toEqual([])
  })
}
