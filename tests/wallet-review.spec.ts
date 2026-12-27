import { test, expect } from '@playwright/test'
import { isolateLogin, setupWallet, openWallet, signInWallet } from './wallet-fixture'
test.use({ trace: 'off', screenshot: 'off', video: 'off', serviceWorkers: 'block' })
test.beforeEach(async ({ context, baseURL }) => isolateLogin(context, baseURL))

test('same-provider metadata arriving only after login restores the checked account without a new prompt', async ({
  page,
}) => {
  // Session rendering can precede provider discovery. Emulate a late response
  // to the new document's request, including after a full page reload.
  await page.addInitScript(() => {
    window.addEventListener('eip6963:requestProvider', () => {
      document.documentElement.dataset.discoveryRequested = 'true'
    })
  })
  const wallet = await setupWallet(page, { delayedAnnouncement: 'manual' })
  const trigger = page.locator('.ax-head .top-wallet')
  const announce = () => page.evaluate(() => window.dispatchEvent(new Event('oddsflock:test-announce')))
  await page.goto('./agents/?publish=1')
  await signInWallet(page)
  await expect(trigger).toHaveAttribute('data-wallet-ready', 'true')
  await announce()
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          localStorage.getItem('predictx.wallet.provider.v1')?.startsWith('test.oddsflock.wallet:') ===
          true,
      ),
    )
    .toBe(true)
  await page.reload()
  await expect(trigger).toHaveAttribute('data-verified', 'true')
  await expect(page.locator('html')).toHaveAttribute('data-discovery-requested', 'true')
  await expect(trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  await announce()
  await expect(trigger).toHaveAttribute('data-wallet-ready', 'true')
  await expect(page.getByRole('button', { name: '复核预测', exact: true })).toBeVisible()
  expect(wallet.calls.filter((method) => method === 'eth_requestAccounts')).toHaveLength(1)
  expect(wallet.calls.filter((method) => method === 'personal_sign')).toHaveLength(1)
})

test('a security verdict blocks the next prompt, even if the provider uses 4001', async ({ page }) => {
  await page.addInitScript(() => {
    const provider = {
      request: async () => {
        const count = Number(sessionStorage.getItem('calls') ?? '0') + 1
        sessionStorage.setItem('calls', String(count))
        throw Object.assign(new Error('This origin is flagged as malicious'), { code: 4001 })
      },
    }
    window.addEventListener('eip6963:requestProvider', () =>
      window.dispatchEvent(
        new CustomEvent('eip6963:announceProvider', {
          detail: { info: { name: 'Security fixture', rdns: 'test.risk.fixture' }, provider },
        }),
      ),
    )
  })
  const actions: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/wallet/')) actions.push(r.postDataJSON()?.action)
  })
  await page.goto('./agents/?publish=1')
  const dialog = await openWallet(page)
  await dialog.locator('.wallet-choice').click()
  await expect(dialog.getByRole('alert')).toContainText('安全风险')
  await expect(dialog.locator('.wallet-continue,.wallet-choice')).toHaveCount(0)
  await expect(dialog.locator('.wallet-risk')).toContainText('已停止钱包操作')
  expect(await page.evaluate(() => sessionStorage.getItem('calls'))).toBe('1')
  expect(actions.every((k) => k === 'session')).toBe(true)
})
test('an account connection cannot sign, issue a challenge or publish before explicit review', async ({
  page,
}) => {
  const actions: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/wallet/')) actions.push(r.postDataJSON()?.action)
  })
  const wallet = await setupWallet(page, { name: 'Isolated test signer' })
  await page.goto('./agents/?publish=1')
  await page.getByRole('button', { name: '使用钱包登录', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('.wallet-choice').click()
  await expect(dialog.getByRole('status')).toContainText('已连接，尚未登录')
  await expect(dialog.getByRole('status')).toContainText(wallet.address)
  await expect(dialog.getByRole('status')).toContainText(new URL(page.url()).host)
  await expect(dialog.locator('.wallet-risk')).toContainText('请拒绝连接')
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0)
  await dialog.getByRole('button', { name: '停止本次登录' }).click()
  await expect(dialog.getByRole('alert')).toContainText('已停止本次登录')
  expect(wallet.calls).not.toContain('personal_sign')
  expect(actions.every((k) => k === 'session')).toBe(true)
})
test('forecast login survives a lost session read after a verified signature', async ({ page }) => {
  let verified = false,
    dropped = 0,
    logouts = 0
  const wallet = await setupWallet(page)
  await page.route('**/api/wallet/', async (r) => {
    const a = r.request().postDataJSON().action
    if (a === 'logout') logouts++
    if (a === 'verify') verified = true
    if (verified && a === 'session' && !dropped) {
      dropped++
      return r.abort('failed')
    }
    return r.continue()
  })
  await page.goto('./agents/?publish=1')
  await page.getByRole('button', { name: '使用钱包登录', exact: true }).click()
  await page.locator('.wallet-choice').click()
  await page.locator('.wallet-continue').click()
  await expect(page.getByRole('dialog')).toBeHidden()
  const trigger = page.locator('.ax-head .top-wallet')
  await expect(trigger).toHaveAttribute('data-verified', 'true')
  await expect(trigger).toHaveAttribute('data-wallet-ready', 'true')
  await expect(page.getByRole('button', { name: '复核预测', exact: true })).toBeVisible()
  expect(dropped).toBe(1)
  expect(logouts).toBe(0)
  expect(wallet.calls.filter((c) => c === 'personal_sign')).toHaveLength(1)
  expect(wallet.calls).not.toContain('eth_sendTransaction')
  await page.evaluate(() => localStorage.removeItem('predictx.wallet.provider.v1'))
  await page.reload()
  await expect(trigger).toHaveAttribute('data-verified', 'true')
  await expect(trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  await expect(page.getByRole('button', { name: '核对已登录钱包', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '使用钱包登录', exact: true })).toHaveCount(0)
  expect(wallet.calls.filter((c) => c === 'personal_sign')).toHaveLength(1)
})
