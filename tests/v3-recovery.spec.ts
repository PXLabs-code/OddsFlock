import { expect, test } from '@playwright/test'
import { attachBrowserEvm } from './v3-harness/browser-evm'
import { loopback, setupWallet, signInWallet } from './wallet-fixture'

// The SIWE response and session cookie must stay out of traces.
test.use({ trace: 'off', serviceWorkers: 'block', reducedMotion: 'reduce' })

test('V3 cross-tab logout cancels an approved review even if the old session check arrives late', async ({
  page,
  context,
  baseURL,
}, info) => {
  test.skip(
    info.project.name !== 'desktop' && process.env.PX_CROSS_TAB !== '1',
    'One shared-session regression per suite',
  )
  test.skip(!baseURL || !loopback(baseURL), 'Local wallet and isolated EVM only')
  const fx = await attachBrowserEvm(page)
  const release = Promise.withResolvers<void>()
  try {
    // Even if cancellation regresses, the test provider must reject any send.
    fx.controls.fault = 'reject'
    await page.route('**/api/v3/history/**', (route) => route.fulfill({ status: 503 }))
    await page.goto('./markets/')
    await signInWallet(page)
    const trigger = page.locator('.ax-head .top-wallet')
    await expect(trigger).toHaveAttribute('data-verified', 'true')

    // Open the account panel in a second tab before starting the short-lived
    // review. It shares the HttpOnly session but has its own provider.
    const other = await context.newPage()
    const second = await setupWallet(other)
    await other.goto('./verify/')
    const otherTrigger = other.locator('.ax-head .top-wallet')
    await expect(otherTrigger).toHaveAttribute('data-verified', 'true')
    await otherTrigger.click()
    const account = other.getByRole('dialog')
    await expect(account.locator('.wallet-addr')).toContainText(fx.owner)
    await page.bringToFront()
    await page.locator('#order .vx-faucet').click({ timeout: 25000 })
    const review = page.locator('.vx-dialog')
    await expect(review).toContainText('10,000 pxUSDC')
    await review.getByRole('checkbox').check()
    const confirm = review.getByRole('button', { name: /在钱包中确认/ })
    await expect(confirm).toBeEnabled()

    // Return the real successful response only after sign-out. The wallet
    // stays connected, so only the application's cancellation can block it.
    const checkoutLocked = () =>
      page.evaluate(async () =>
        (await navigator.locks.query()).held?.some((lock) => lock.name?.startsWith('px:v3:')),
      )
    let checkedAddress = ''
    await page.route('**/api/wallet/', async (route) => {
      const request = route.request()
      if (!loopback(request.url())) return route.abort()
      if (checkedAddress || request.postDataJSON()?.action !== 'session' || !(await checkoutLocked()))
        return route.fallback()
      const response = await route.fetch({ maxRedirects: 0 })
      checkedAddress = (await response.json()).session?.address || 'missing'
      await release.promise
      await route.fulfill({ response })
    })
    await confirm.click()
    await expect.poll(() => checkedAddress).toBe(fx.owner)
    await other.bringToFront()
    await account.getByRole('button', { name: '退出钱包登录', exact: true }).click()
    await expect(account).toBeHidden()
    await expect(otherTrigger).toHaveText('钱包登录')
    await page.bringToFront()
    await expect(trigger).toHaveText('钱包登录')
    await expect(review.getByRole('alert')).toContainText('重新用钱包登录')
    await expect(confirm).toHaveCount(0)
    expect(await checkoutLocked()).toBe(true)
    release.resolve()
    await expect.poll(checkoutLocked).toBe(false)
    await expect(review.getByRole('alert')).toContainText('重新用钱包登录')
    expect(fx.wallet.calls.filter((method) => method === 'personal_sign')).toHaveLength(1)
    expect(fx.wallet.calls).not.toContain('eth_sendTransaction')
    expect(second.calls).not.toContain('eth_sendTransaction')
    expect(fx.controls.calls).toBe(0)
    expect(fx.sent).toHaveLength(0)
    expect((await fx.portfolio()).faucetClaimed).toBe(false)
    expect(fx.failures).toEqual([])
  } finally {
    release.resolve()
    await fx.stop()
  }
})
