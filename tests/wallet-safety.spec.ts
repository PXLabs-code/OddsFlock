import { expect, test, type Page } from '@playwright/test'
import { probeWallet } from './wallet-failure-fixture'
import { isolateLogin, openWallet, setupWallet, signInWallet } from './wallet-fixture'

test.use({ trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' })
test.beforeEach(async ({ context, baseURL }) => isolateLogin(context, baseURL))

const top = (page: Page) => page.locator('.ax-head .top-wallet')

test('late EIP-6963 metadata replaces only the same legacy provider and survives a refresh', async ({
  page,
}) => {
  const wallet = await setupWallet(page, { delayedAnnouncement: true })
  await page.goto('./agents/?publish=1')
  const dialog = await openWallet(page)
  const choice = dialog.locator('.wallet-choice')
  await expect(choice).toHaveCount(1)
  await expect(choice).toContainText('test.oddsflock.wallet')
  expect(wallet.calls).toEqual([])
  await choice.click()
  await dialog.locator('.wallet-continue').click()
  await expect(top(page)).toHaveAttribute('data-wallet-ready', 'true')
  await page.reload()
  await expect(top(page)).toHaveAttribute('data-wallet-ready', 'true')
  expect(wallet.calls.filter((m) => m === 'eth_requestAccounts')).toHaveLength(1)
  expect(wallet.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
})

test('a late identifier collision cancels an active review without challenging or signing', async ({
  page,
}) => {
  const wallet = await setupWallet(page, { delayedAnnouncement: 'manual' })
  let challenges = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/wallet/') && request.postDataJSON()?.action === 'challenge')
      challenges++
  })
  await page.goto('./agents/?publish=1')
  const dialog = await openWallet(page)
  await dialog.locator('.wallet-choice').click()
  await expect(dialog.locator('.wallet-continue')).toBeVisible()
  await page.evaluate(() => {
    const detail = {
      info: { name: 'Second wallet', rdns: 'test.oddsflock.wallet' },
      provider: { request: async () => [] },
    }
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
    window.dispatchEvent(new Event('oddsflock:test-announce'))
  })
  await expect(dialog.locator('[data-code="SESSION_CHANGED"]')).toBeVisible()
  await expect(dialog.locator('.wallet-choice:disabled')).toHaveCount(2)
  expect(challenges).toBe(0)
  expect(wallet.calls).not.toContain('personal_sign')
})

for (const outcome of ['confirmed', 'lost body', 'failed revocation'] as const)
  test(
    'risk during in-flight verification keeps wallet actions blocked with ' + outcome,
    async ({ page }) => {
      const wallet = await setupWallet(page)
      const gate = Promise.withResolvers<void>()
      let successful = false
      let revoked = 0
      let logouts = 0
      let empty = false
      await page.route('**/api/wallet/', async (route) => {
        const request = route.request().postDataJSON()
        if (request.action === 'challenge') return route.fallback()
        if (request.action === 'logout') {
          logouts++
          if (outcome === 'failed revocation' && logouts === 1)
            return route.fulfill({ status: 503, json: { error: 'unavailable' } })
        }
        const response = await route.fetch({ maxRedirects: 0 })
        if (request.action === 'verify') {
          successful = response.status() === 200
          await gate.promise
          if (outcome === 'lost body') return route.fulfill({ response, body: '{' })
        }
        if (request.action === 'logout' && request.expected && response.ok()) revoked++
        if (request.action === 'session' && revoked) empty = (await response.json()).session === null
        return route.fulfill({ response })
      })
      await page.goto('./agents/?publish=1')
      const dialog = await openWallet(page)
      await dialog.locator('.wallet-choice').click()
      await dialog.locator('.wallet-continue').click()
      try {
        await expect.poll(() => successful).toBe(true)
        await dialog.locator('.wallet-report-risk').click()
        await expect(top(page)).toHaveAttribute('data-blocked', 'true')
      } finally {
        gate.resolve()
      }
      if (outcome !== 'confirmed') {
        await expect(dialog.locator('[data-session-retained]')).toBeVisible()
        await expect(top(page)).not.toHaveAttribute('data-wallet-ready', 'true')
        expect(logouts).toBe(outcome === 'lost body' ? 0 : 1)
        await dialog.getByRole('button', { name: '退出钱包登录', exact: true }).click()
        await expect(dialog).toBeHidden()
      }
      await expect.poll(() => empty).toBe(true)
      await expect(top(page)).toHaveAttribute('data-blocked', 'true')
      await expect(top(page)).not.toHaveAttribute('data-wallet-ready', 'true')
      expect(revoked).toBe(1)
      expect(wallet.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
    },
  )

test('a fresh login has an ordered, credential-free diagnostic and no spending RPC', async ({
  page,
  baseURL,
}) => {
  const p = await probeWallet(page, baseURL, 'control')
  await p.start()
  await expect(p.formReady).toBeVisible()
  await p.trigger.click()
  const diagnostics = p.dialog.locator('.wallet-diagnostics')
  await diagnostics.locator('summary').click()
  const names = await diagnostics.locator('li[data-result="ok"] span code').allTextContents()
  expect(names).toEqual([
    'wallet_discovery',
    'account_request',
    'chain_check',
    'account_review',
    'pre_challenge_recheck',
    'challenge_request',
    'challenge_received',
    'siwe_validation',
    'signer_recheck',
    'signature_requested',
    'signature_received',
    'post_sign_recheck',
    'signature_verified',
    'session_confirmed',
    'application_ready',
  ])
  // Check booleans so even failed assertions never render the values.
  expect(
    await diagnostics.evaluate(
      (node) =>
        !/0x[\da-f]{8}|nonce:|wants you to sign|px-wallet|issued at:|https?:\/\//i.test(node.outerHTML),
    ),
  ).toBe(true)
  expect(
    await page.evaluate(() => {
      const storage = [localStorage, sessionStorage].map((s) => JSON.stringify(s)).join(' ')
      return !/0x[\da-f]{40}|nonce:|wants you to sign|px-wallet|issued at:/i.test(storage)
    }),
  ).toBe(true)
  await p.check(1, 1)
  expect(
    p.wallet.calls.every((m) =>
      ['eth_accounts', 'eth_requestAccounts', 'eth_chainId', 'personal_sign'].includes(m),
    ),
  ).toBe(true)
})

test('two rapid review clicks and a return visit require one new signature each, never a transaction', async ({
  page,
}) => {
  const wallet = await setupWallet(page)
  await page.goto('./agents/?publish=1')
  const actions: string[] = []
  page.on('request', (req) => {
    if (req.url().endsWith('/api/wallet/')) actions.push(req.postDataJSON().action)
  })
  for (const count of [1, 2]) {
    const dialog = await openWallet(page)
    await dialog.locator('.wallet-choice').click()
    await dialog.locator('.wallet-continue').evaluate((button) => {
      ;(button as HTMLButtonElement).click()
      ;(button as HTMLButtonElement).click()
    })
    await expect(top(page)).toHaveAttribute('data-wallet-ready', 'true')
    expect(wallet.calls.filter((m) => m === 'personal_sign')).toHaveLength(count)
    expect(actions.filter((a) => a === 'challenge')).toHaveLength(count)
    expect(actions.filter((a) => a === 'verify')).toHaveLength(count)
    await top(page).click()
    await dialog.getByRole('button', { name: '退出钱包登录' }).click()
    await expect(top(page)).toHaveAttribute('data-wallet-state', 'disconnected')
    expect(actions.filter((a) => a === 'logout')).toHaveLength(count)
  }
  expect(wallet.calls.some((m) => m.includes('Transaction') || m.includes('TypedData'))).toBe(false)
})

test('an expired click needs a new gesture, but never a new challenge', async ({ page, baseURL }) => {
  // Simulate loss of transient activation without waiting for a browser-specific deadline.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true,
      value: { isActive: false },
    })
  })
  const p = await probeWallet(page, baseURL, 'control')
  await p.start()
  const resume = p.dialog.locator('.wallet-resume')
  await expect(resume).toBeVisible()
  await p.check(0, 0)
  await page.evaluate(() => {
    Reflect.deleteProperty(navigator, 'userActivation')
  })
  await resume.click()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  await p.check(1, 1)
})

test('a concurrent sign-in in another tab cannot prompt the wallet while the review lock is held', async ({
  page,
  context,
}) => {
  const first = await setupWallet(page)
  const secondPage = await context.newPage()
  const second = await setupWallet(secondPage)
  await page.goto('./agents/?publish=1')
  await secondPage.goto('./agents/?publish=1')
  const review = await openWallet(page)
  await review.locator('.wallet-choice').click()
  await expect(review.locator('.wallet-continue')).toBeVisible()
  await secondPage.bringToFront()
  const competing = await openWallet(secondPage)
  await competing.locator('.wallet-choice').click()
  await expect(competing.locator('[data-code="LOGIN_BUSY"]')).toBeVisible()
  expect(second.calls).toEqual([])
  await page.bringToFront()
  await review.getByRole('button', { name: '停止本次登录' }).click()
  await expect(review.locator('[data-code="LOGIN_CANCELLED"]')).toBeVisible()
  expect(first.calls).not.toContain('personal_sign')
})

test('409 is a session conflict, never a request to replay the challenge', async ({ page }) => {
  const wallet = await setupWallet(page)
  let challenges = 0
  await page.route('**/api/wallet/', async (route) => {
    if (route.request().postDataJSON().action === 'challenge') {
      challenges++
      return route.fulfill({ status: 409, json: { error: 'changedSession' } })
    }
    return route.fallback()
  })
  await page.goto('./agents/?publish=1')
  const dialog = await openWallet(page)
  await dialog.locator('.wallet-choice').click()
  await dialog.locator('.wallet-continue').click()
  await expect(
    dialog.locator('[data-stage="challenge_request"][data-code="SESSION_CHANGED"]'),
  ).toBeVisible()
  await expect(top(page)).not.toHaveAttribute('aria-busy', 'true')
  expect(challenges).toBe(1)
  expect(wallet.calls).not.toContain('personal_sign')
})

test('a runtime safety stop detaches an existing signer, keeps guarded logout and survives a delayed refresh', async ({
  page,
  context,
}) => {
  const wallet = await setupWallet(page)
  const stale = await context.newPage()
  await setupWallet(stale)
  await page.goto('./agents/?publish=1')
  await signInWallet(page)
  await expect(top(page)).toHaveAttribute('data-wallet-ready', 'true')
  await stale.goto('./positions/')
  await expect(top(stale)).toHaveAttribute('data-verified', 'true')
  let guarded = false
  await page.route('**/api/wallet/', async (route) => {
    const body = route.request().postDataJSON()
    if (body.action === 'logout') guarded = !!body.expected
    if (body.action !== 'session') return route.fallback()
    const response = await route.fetch({ maxRedirects: 0 })
    const { session } = await response.json()
    return route.fulfill({ json: { session: null, readOnly: true, logoutSession: session } })
  })
  await page.bringToFront()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  for (const tab of [page, stale]) {
    await expect(top(tab)).toHaveAttribute('data-blocked', 'true')
    await expect(top(tab)).not.toHaveAttribute('data-wallet-ready', 'true')
    await expect(tab.locator('[data-wallet-paused]').first()).toBeVisible()
  }
  await top(page).click()
  await expect(page.locator('[data-code="READ_ONLY"]')).toBeVisible()
  await page.getByRole('button', { name: '退出钱包登录' }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
  expect(guarded).toBe(true)
  expect(wallet.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
  await stale.reload()
  await expect(top(stale)).toBeEnabled()
  await expect(top(stale)).not.toHaveAttribute('data-verified', 'true')
})

test('a session read failure exposes no provider and retries only a read', async ({ page }) => {
  const wallet = await setupWallet(page)
  let offline = true
  await page.route('**/api/wallet/', (route) => (offline ? route.abort() : route.fallback()))
  await page.goto('./agents/?publish=1')
  await top(page).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('[data-stage="session_confirmed"][data-code="API_NETWORK"]')).toBeVisible()
  await expect(dialog.locator('.wallet-choice')).toHaveCount(0)
  offline = false
  await dialog.locator('button.wallet-action').first().click()
  await expect(dialog.locator('.wallet-choice')).toBeEnabled()
  expect(wallet.calls).toEqual([])
})
