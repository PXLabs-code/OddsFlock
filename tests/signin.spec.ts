import { expect, test, type Page } from '@playwright/test'
import { loopback, openWallet, setupWallet, signInWallet } from './wallet-fixture'

// Playwright traces include HTTP payloads, which must never retain a SIWE proof.
test.use({ trace: 'off' })
test.beforeEach(async ({ baseURL }) => {
  test.skip(!baseURL || !loopback(baseURL), 'Ephemeral EOA fixture is local only')
})

async function session(page: Page, baseURL: string | undefined) {
  if (!baseURL || !loopback(baseURL)) throw Error('Local app required')
  return page.evaluate(async (url) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'session' }),
    })
    if (!response.ok) throw Error('Cannot check the wallet session')
    return (await response.json()).session as {
      address: string
      chainId: number
      expiresAt: number
    } | null
  }, new URL('api/wallet/', baseURL).toString())
}

async function assertFits(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
}

async function guardedLogout(page: Page, current: Awaited<ReturnType<typeof session>>) {
  const response = await page.waitForResponse(
    (r) => r.url().endsWith('/api/wallet/') && r.request().postDataJSON()?.action === 'logout',
  )
  expect(response.request().postDataJSON()).toEqual({ action: 'logout', expected: current })
  expect(response.status()).toBe(200)
  // A delayed logout response must not erase a newer sign-in in a separate tab.
  expect((await response.headerValue('set-cookie')) === null).toBe(true)
}

test('no injected provider offers a safe in-wallet browser fallback without requesting secrets', async ({
  page,
}) => {
  await page.goto('./')
  const dialog = await openWallet(page)
  await expect(dialog.locator('.w3-callout')).toContainText('钱包浏览器')
  await expect(dialog.locator('.wallet-safety')).toContainText('请勿输入助记词或私钥')
  await expect(dialog.locator('input, textarea')).toHaveCount(0)
  await assertFits(page)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).not.toBeVisible()
})

test('EIP-6963 sign-in, chain switch, refresh, HTTP-only session, explicit logout', async ({
  page,
  baseURL,
}) => {
  const wallet = await setupWallet(page, { chainId: 1 })
  await page.goto('./')
  const dialog = await openWallet(page)
  await expect(dialog.locator('.wallet-choice')).toHaveCount(1)
  await expect(dialog.locator('.wallet-choice')).toContainText('PredictX Test Wallet')
  expect(wallet.calls).not.toContain('eth_requestAccounts')
  await assertFits(page)
  await dialog.locator('.wallet-choice').click()
  await expect(page).toHaveURL(/\/web3\/(?:[?#].*)?$/)
  expect(wallet.calls).toContain('wallet_switchEthereumChain')
  const current = await session(page, baseURL)
  expect(current).toMatchObject({ address: wallet.address, chainId: 31337 })
  expect(await page.evaluate(() => document.cookie.includes('px-wallet'))).toBe(false)
  const trigger = page.locator('.topbar .top-wallet')
  await expect(trigger).toContainText(wallet.address.slice(-4))
  await page.reload()
  await expect(trigger).toContainText(wallet.address.slice(-4))
  expect(await session(page, baseURL)).toEqual(current)
  expect(wallet.calls.filter((method) => method === 'personal_sign')).toHaveLength(1)
  await trigger.click()
  await expect(dialog.locator('.wallet-addr')).toContainText(wallet.address)
  await assertFits(page)
  await Promise.all([
    guardedLogout(page, current),
    dialog.getByRole('button', { name: '退出钱包登录', exact: true }).click(),
  ])
  await expect(dialog).toBeHidden()
  await expect(trigger).toHaveText('钱包登录')
  expect(await session(page, baseURL)).toBeNull()
  expect(wallet.calls).not.toContain('eth_sendTransaction')
})

test('two tabs with the same wallet RDNS cannot revoke the newer account from the old provider', async ({
  page,
  context,
  baseURL,
}, info) => {
  // A single two-tab run keeps the default desktop + mobile suite within
  // the local server's 12-challenge/minute cap, without weakening the limiter.
  test.skip(info.project.name !== 'desktop', 'Shared-session regression runs once per suite')
  if (!baseURL || !loopback(baseURL)) throw Error('Local app required')
  const next = await context.newPage()
  // setupWallet advertises test.predictx.wallet in both tabs, but each setup
  // creates independent keys and provider event handlers.
  const first = await setupWallet(page)
  const second = await setupWallet(next)
  expect(second.address).not.toBe(first.address)
  await page.goto('./')
  await signInWallet(page)
  const before = await session(page, baseURL)
  expect(before?.address).toBe(first.address)

  await next.goto('./web3/')
  const newTrigger = next.locator('.topbar .top-wallet')
  await expect(newTrigger).toContainText(first.address.slice(-4))
  await newTrigger.click()
  const dialog = next.getByRole('dialog')
  await expect(dialog.locator('.wallet-addr')).toContainText(first.address)
  await dialog.getByRole('button', { name: '更换钱包或网络', exact: true }).click()
  await dialog.locator('select.net-picker').selectOption('31337')
  await dialog.locator('.wallet-choice').click()
  await expect(dialog).toBeHidden()
  await expect(newTrigger).toContainText(second.address.slice(-4))
  const after = await session(next, baseURL)
  expect(after?.address).toBe(second.address)

  // Simulate a callback captured before the other tab replaced the shared
  // HttpOnly cookie. The browser supplies the new cookie automatically.
  const conflict = await page.evaluate(
    async ({ url, expected }) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'logout', expected }),
      })
      return { status: response.status, error: (await response.json()).error }
    },
    { url: new URL('api/wallet/', baseURL).toString(), expected: before },
  )
  expect(conflict).toEqual({ status: 409, error: 'changedSession' })
  await page.bringToFront()
  const oldTrigger = page.locator('.topbar .top-wallet')
  await expect(oldTrigger).toContainText(second.address.slice(-4))
  await first.setChain(1)
  await page.reload()
  await expect(oldTrigger).toContainText(second.address.slice(-4))
  await first.disconnect()
  await oldTrigger.click()
  await expect(page.getByRole('dialog').locator('.wallet-addr')).toContainText(second.address)
  expect(await session(next, baseURL)).toEqual(after)
  expect(first.calls.filter((method) => method === 'personal_sign')).toHaveLength(1)
  expect(second.calls.filter((method) => method === 'personal_sign')).toHaveLength(1)
  expect(first.transactions).toHaveLength(0)
  expect(second.transactions).toHaveLength(0)
})

test('cancelled signatures leave no authenticated state or transaction', async ({ page, baseURL }) => {
  const wallet = await setupWallet(page, { rejectSign: true })
  await page.goto('./')
  const dialog = await openWallet(page)
  await dialog.locator('.wallet-choice').click()
  await expect(dialog.locator('.wallet-error')).toContainText('已取消钱包请求')
  await expect(dialog.locator('.wallet-choice')).toBeEnabled()
  expect(await session(page, baseURL)).toBeNull()
  expect(wallet.calls.filter((method) => method === 'personal_sign')).toHaveLength(1)
  expect(wallet.calls).not.toContain('eth_sendTransaction')
})

test('invalid challenge is refused before any wallet prompt to sign', async ({ page }) => {
  const wallet = await setupWallet(page)
  await page.route('**/api/wallet/', (route) => {
    const action = route.request().postDataJSON()?.action
    if (action === 'challenge') return route.fulfill({ json: { message: 'Invalid sign-in message' } })
    return route.fallback()
  })
  await page.goto('./')
  const dialog = await openWallet(page)
  await dialog.locator('.wallet-choice').click()
  await expect(dialog.locator('.wallet-error')).toContainText('签名未通过验证')
  expect(wallet.calls).not.toContain('personal_sign')
  expect(wallet.calls).not.toContain('eth_sendTransaction')
})

// Callback invalidation must also hold for touch devices and browser wallets.
for (const event of ['account', 'chain', 'disconnect'] as const) {
  test('session revoked on provider ' + event + ' change', async ({ page, baseURL }) => {
    const wallet = await setupWallet(page)
    await page.goto('./')
    await signInWallet(page)
    const trigger = page.locator('.topbar .top-wallet')
    await expect(trigger).toContainText(wallet.address.slice(-4))
    const current = await session(page, baseURL)
    expect(current?.address).toBe(wallet.address)
    await Promise.all([
      guardedLogout(page, current),
      event === 'chain'
        ? wallet.setChain(1)
        : event === 'account'
          ? wallet.setAccount(1)
          : wallet.disconnect(),
    ])
    await expect(trigger).toHaveText('钱包登录')
    await expect.poll(() => session(page, baseURL)).toBeNull()
    expect(wallet.calls).not.toContain('eth_sendTransaction')
  })
}
