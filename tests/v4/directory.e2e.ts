import { test, expect, type Page, type Locator } from '@playwright/test'
import type { Snapshot } from '../../src/v4/types'
import { wallet } from './public-data.mjs'

// These tests run only against the temporary local server from
// scripts/v4-browser.config.ts, never against a user-selected URL or file.
function guard(page: Page) {
  const unexpected: string[] = []
  page.on('pageerror', (error) => unexpected.push(error.message))
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.hostname !== '127.0.0.1' || (url.pathname.startsWith('/api/') && url.pathname !== '/api/v4/'))
      unexpected.push(url.pathname)
  })
  return unexpected
}

async function layout(page: Page) {
  await expect(page.getByTestId('viewer')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(
    true,
  )
}

async function commit(page: Page, button: Locator): Promise<Snapshot> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/v4/' && r.request().method() === 'POST',
    ),
    button.click(),
  ])
  expect(response.status()).toBe(200)
  const headers = await response.request().allHeaders()
  const origin = new URL(page.url()).origin
  expect(headers.origin).toBe(origin)
  expect([undefined, origin + '/']).toContain(headers.referer)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  return (await response.json()).snapshot
}

async function switchTo(page: Page, user: 'demo-a' | 'demo-b') {
  await page.getByTestId('viewer').click()
  const [reply] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).searchParams.get('viewer') === user),
    page.getByTestId(user).click(),
  ])
  expect((await reply.json()).snapshot.viewer.id).toBe(user)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await layout(page)
}

async function interest(page: Page, amount: string) {
  await page.getByTestId('follow').click()
  const confirm = page.getByTestId('confirm-follow')
  await expect(page.getByTestId('accept-risk')).not.toBeChecked()
  await page.getByTestId('follow-amount').fill(amount)
  await expect(confirm).toBeDisabled()
  await page.getByTestId('accept-risk').check()
  await expect(confirm).toBeEnabled()
  return commit(page, confirm)
}

test('first visit, independent rankings, public source and four windows without a wallet or direct browser API calls', async ({
  page,
}) => {
  const unexpected = guard(page)
  await page.goto('/v4/')
  await layout(page)
  await expect(page.getByTestId('scope-traders')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('period-week')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('metric-pnl')).toHaveAttribute('aria-pressed', 'true')
  const rows = page.getByTestId('trader-row')
  await expect(page.getByTestId('coverage')).toContainText('ROI 2/4')
  await expect(rows.first()).toHaveAttribute('data-agent', 'poly-' + wallet(2))
  await expect(page.getByTestId('follow')).toHaveCount(0)
  await page.getByTestId('metric-roi').click()
  await expect(rows.first()).toHaveAttribute('data-agent', 'poly-' + wallet(1))
  await rows.first().getByTestId('detail-link').click()
  await expect(page.locator('a[href="https://polymarket.com/event/demo-weather"]')).toBeVisible()
  await expect(
    page.locator('a[href="https://polymarket.com/profile/' + wallet(1) + '"]').first(),
  ).toBeVisible()
  await expect(page.getByTestId('follow')).toHaveCount(0)
  await expect(page.getByTestId('watch')).toHaveCount(0)
  await page.goBack()
  await expect(page.getByTestId('metric-roi')).toHaveAttribute('aria-pressed', 'true')
  for (const period of ['day', 'all', 'month', 'week']) {
    await page.getByTestId('period-' + period).click()
    await expect(page.getByTestId('period-' + period)).toHaveAttribute('aria-pressed', 'true')
    if (period === 'month') await expect(rows).toHaveCount(0)
    else await expect(rows.first()).toBeVisible()
  }
  await page.getByTestId('scope-agents').click()
  await expect(rows).toHaveCount(0)
  await expect(page.getByTestId('agent-row')).toHaveCount(0)
  expect(unexpected).toEqual([])
})

for (const mobile of [false, true]) {
  test.describe(mobile ? 'mobile' : 'desktop', () => {
    if (mobile)
      test.use({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: process.env.ODDSFLOCK_TEST_BROWSER !== 'firefox',
      })
    test('two profiles register, bookmark, revise, withdraw, persist and archive without transferring funds', async ({
      page,
    }) => {
      const unexpected = guard(page)
      const own = mobile ? 'demo-b' : 'demo-a'
      const visitor = mobile ? 'demo-a' : 'demo-b'
      const query = mobile ? '&lang=en' : ''
      // Wallet 6 is intentionally unavailable, to check withdrawal while offline.
      const address = wallet(mobile ? 6 : 1)
      const name = mobile ? 'Lark Research' : '白鹭策略'
      await page.goto('/v4/?tab=studio' + query)
      if (mobile) await switchTo(page, own)
      await layout(page)
      const button = page.getByTestId('register')
      await button.click()
      await page.getByTestId('new-name').fill(name)
      await page.getByTestId('new-description').fill('A sample strategy for isolated testing')
      await page.getByTestId('new-address').fill(wallet(0))
      await expect(page.getByTestId('confirm-register')).toBeDisabled()
      await page.getByTestId('new-address').fill(address)
      const registered = await commit(page, page.getByTestId('confirm-register'))
      const agent = registered.agents.find((a) => a.polymarketAddress === address)!
      expect(agent.creatorId).toBe(own)
      expect(agent.myIntentMicro).toBe(0)
      expect(agent.source === 'unavailable').toBe(mobile)
      await expect(button).toBeDisabled()
      const managed = page.getByTestId('managed-agent').filter({ hasText: name })
      await expect(managed).toBeVisible()
      const agentUrl = '/v4/?agent=' + agent.id + query
      await page.goto(agentUrl)
      await expect(page.getByTestId('listing-history')).toContainText(
        mobile ? 'Breakdown unavailable' : '登记前',
      )
      await layout(page)
      await expect(page.getByTestId('follow')).toHaveCount(0)
      if (!mobile) {
        // The monthly PnL request is rate limited. Closed ROI still works.
        await page.getByTestId('period-month').click()
        await expect(page.getByText('PnL 暂缺', { exact: true }).first()).toBeVisible()
        await expect(page.getByText('+15.00%', { exact: true }).first()).toBeVisible()
        await page.getByTestId('period-week').click()
        await expect(page.getByText('PnL 暂缺', { exact: true })).toHaveCount(0)
      }
      await switchTo(page, visitor)
      await expect(page.getByTestId('follow')).toBeVisible()
      const watch = page.getByTestId('watch')
      const watched = await commit(page, watch)
      expect(watched.agents.find((r) => r.id === agent.id)?.watchers).toBe(1)
      await expect(watch).toHaveAttribute('aria-pressed', 'true')
      const saved = await interest(page, '100')
      expect(saved.agents.find((r) => r.id === agent.id)?.myIntentMicro).toBe(100_000_000)
      await page.reload()
      await expect(page.getByTestId('cancel-follow')).toBeVisible()
      const changed = await interest(page, '80.000001')
      const mine = changed.agents.find((r) => r.id === agent.id)!
      expect(mine.intentMicro).toBeNull()
      expect(mine.myIntentMicro).toBe(80_000_001)
      expect(mine.intentCount).toBe(1)
      await page.goto('/v4/?tab=portfolio' + query)
      await layout(page)
      await page.getByTestId('cancel-follow').click()
      const withdrawn = await commit(page, page.getByTestId('confirm-cancel-follow'))
      const tracked = withdrawn.agents.find((r) => r.id === agent.id)!
      expect(tracked.watching).toBe(true)
      expect(tracked.intentMicro).toBe(0)
      await interest(page, '25.5')
      await switchTo(page, own)
      await page.goto('/v4/?tab=studio' + query)
      await expect(managed).toContainText(mobile ? 'Hidden' : '已隐藏')
      await expect(managed).not.toContainText('25.5')
      await managed.getByTestId('archive').click()
      const archived = await commit(page, page.getByTestId('confirm-archive'))
      const after = archived.agents.find((r) => r.id === agent.id)!
      expect(after.archivedAt).not.toBeNull()
      expect([after.intentMicro, after.intentCount, after.watchers, after.pnlRank]).toEqual([
        0,
        0,
        1,
        null,
      ])
      await page.goto(agentUrl)
      await expect(page.getByTestId('listing-history')).toContainText(
        mobile ? 'Breakdown unavailable' : '登记前',
      )
      await switchTo(page, visitor)
      await expect(page.getByTestId('follow')).toHaveCount(0)
      await expect(watch).toHaveAttribute('aria-pressed', 'true')
      const removed = await commit(page, watch)
      expect(removed.agents.find((r) => r.id === agent.id)?.watchers).toBe(0)
      await layout(page)
      expect(unexpected).toEqual([])
    })
  })
}

test('mobile reference page: English, narrow layout, keyboard and unavailable leaderboard', async ({
  page,
}) => {
  const unexpected = guard(page)
  await page.setViewportSize({ width: 320, height: 720 })
  await page.goto('/v4/?lang=en&scope=traders')
  await layout(page)
  await page.getByTestId('viewer').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('viewer')).toBeFocused()
  await page.getByTestId('period-month').click()
  await expect(page.getByTestId('period-month')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('trader-row')).toHaveCount(0)
  await page.getByTestId('period-week').click()
  await page.getByTestId('trader-row').first().getByTestId('detail-link').click()
  await expect(page.getByText('Demo weather market')).toBeVisible()
  await expect(page.getByText('Over 20 degrees · Open')).toBeVisible()
  await expect(page.getByText('Below 10 degrees · Redeemable')).toBeVisible()
  const plot = page.getByRole('slider')
  await expect(plot).toHaveAttribute('aria-valuetext', /35\.00 USDC/)
  await plot.press('ArrowLeft')
  await expect(plot).toHaveAttribute('aria-valuetext', /25\.00 USDC/)
  await layout(page)
  expect(unexpected).toEqual([])
})

test('dedicated launcher serves only discovery. Legacy wallet, transaction and public API requests are not routed', async ({
  request,
}) => {
  for (const [url, location] of [
    ['/', '/v4/'],
    ['/en/', '/v4/?lang=en'],
  ]) {
    const r = await request.get(url, { maxRedirects: 0 })
    expect(r.status()).toBe(307)
    expect(r.headers().location).toBe(location)
  }
  for (const path of [
    '/positions/',
    '/api/v1/',
    '/web3/',
    '/agents/',
    '/api/wallet/',
    '/api/v4/agent/',
    '/sdk/v3.mjs',
  ]) {
    expect((await request.get(path)).status()).toBe(404)
  }
  expect((await request.post('/api/wallet/', { data: { action: 'session' } })).status()).toBe(404)
  expect((await request.get('/api/v4/?viewer=demo-a&period=week')).status()).toBe(403)
  const bad = await request.post('/api/v4/', {
    headers: { Origin: 'https://unrelated.invalid', 'X-OddsFlock-Lab': '1' },
    data: {},
  })
  expect(bad.status()).toBe(403)
  expect(bad.headers()['access-control-allow-origin']).toBeUndefined()
})

test('history review presents bounded progress, separates missing costs and uses realized-only decline', async ({
  page,
}) => {
  const unexpected = guard(page)
  await page.goto('/v4/?agent=poly-' + wallet(7) + '&lang=en')
  const evidence = page.getByTestId('history-evidence')
  await expect(evidence).toContainText('Partial history')
  await expect(page.getByTestId('realized-drawdown')).toContainText('8.00')
  await page.getByTestId('inspect').click()
  await expect(evidence).toContainText('Period covered')
  await expect(evidence).toContainText('33.33%')
  await expect(evidence).toContainText('Reviewed closed ROI estimate—')
  await expect(evidence).toContainText('Profitable 1 · Flat 1 · Losing 1')
  await page.getByTestId('period-day').click()
  await expect(evidence).toContainText('Partial history')
  await expect(evidence).not.toContainText('33.33%')
  await page.goto('/v4/?agent=poly-' + wallet(4))
  await page.getByTestId('inspect').click()
  await expect(evidence.getByRole('alert')).toContainText('复核未完成')
  await expect(page.getByTestId('inspect')).toBeEnabled()
  expect(unexpected).toEqual([])
})

test('local public observation history deduplicates refreshes and exports only the chosen address and window', async ({
  page,
}) => {
  const unexpected = guard(page)
  await page.goto('/v4/?agent=poly-' + wallet(1))
  const history = page.getByTestId('trail')
  await expect(history).toContainText('地址榜单')
  await expect(history.locator('li')).toHaveCount(1)
  await page.reload()
  await expect(history.locator('li')).toHaveCount(1)
  await page.evaluate(() => {
    const descriptor = window as typeof window & { record?: Blob }
    URL.createObjectURL = (blob) => {
      descriptor.record = blob as Blob
      return 'blob:local-test'
    }
    HTMLAnchorElement.prototype.click = function () {}
  })
  await history.getByTestId('export-observations').click()
  const raw = await page.evaluate(() => (window as typeof window & { record: Blob }).record.text())
  expect(raw).not.toMatch(/demo-|intent|viewer|watching|creatorId|myIntent|description/)
  const saved = JSON.parse(raw)
  expect(saved.address).toEqual(wallet(1))
  expect(saved.period).toEqual('week')
  expect(saved.samples[0].roiBps).toEqual(1500)
  expect(saved.samples[0].formula).toEqual('closed-v1')
  await page.getByTestId('period-day').click()
  await expect(history).toContainText('1D')
  await expect(history.locator('li')).toHaveCount(1)
  expect(unexpected).toEqual([])
})
