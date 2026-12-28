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
  await page.goto('/v4/?legacy=1')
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
    // Read the actual declaration file from the isolated synthetic server.
    test.use({ acceptDownloads: true })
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
      await managed.getByTestId('add-release').click()
      await page.getByTestId('release-category').selectOption('sports')
      await page.getByTestId('release-method').selectOption('assisted')
      await page.getByTestId('release-description').fill('Version two documentation')
      await page.getByTestId('release-changes').fill('api_key=sample')
      await expect(page.getByTestId('release-save')).toBeDisabled()
      await page.getByTestId('release-changes').fill('Lower exposure per market')
      await layout(page)
      const released = await commit(page, page.getByTestId('release-save'))
      expect(released.agents.find((a) => a.id === agent.id)?.disclosure?.version).toBe(2)
      const agentUrl = '/v4/?agent=' + agent.id + query
      await page.goto(agentUrl)
      await expect(page.getByTestId('listing-history')).toContainText(
        mobile ? 'Breakdown unavailable' : '登记前',
      )
      await layout(page)
      await expect(page.getByTestId('follow')).toHaveCount(0)
      await expect(page.getByTestId('version-record')).toContainText('Lower exposure per market')
      await expect(page.getByTestId('new-question')).toHaveCount(0)
      await page.getByTestId('select-release').selectOption('1')
      await expect(page.getByTestId('version-record')).toContainText(
        'A sample strategy for isolated testing',
      )
      await layout(page)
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
      await page.getByTestId('new-question').click()
      await page.getByTestId('question-topic').selectOption('attribution')
      await page.getByTestId('question-ground').selectOption('mixed_versions')
      await commit(page, page.getByTestId('submit-question'))
      await expect(page.getByTestId('case-status')).toHaveText(mobile ? 'Awaiting reply' : '待回应')
      await expect(page.getByTestId('question-answer')).toHaveCount(0)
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
      await page.goto(agentUrl)
      await page.getByTestId('question-answer').click()
      await page.getByTestId('answer-reason').selectOption('contested')
      await commit(page, page.getByTestId('confirm-answer'))
      await expect(page.getByTestId('case-status')).toHaveText(mobile ? 'Reply recorded' : '已回应')
      await page.getByTestId('question-refer').click()
      await commit(page, page.getByTestId('confirm-refer'))
      await expect(page.getByTestId('case-status')).toHaveText(
        mobile ? 'Independent review pending' : '待独立复核',
      )
      await page.goto('/v4/?tab=studio' + query)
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
      await page.getByTestId('question-withdraw').click()
      await commit(page, page.getByTestId('confirm-withdraw'))
      await expect(page.getByTestId('review-case').getByRole('listitem')).toHaveCount(4)
      await expect(page.getByTestId('add-release')).toHaveCount(0)
      await expect(page.getByTestId('question-total')).toContainText('1')
      const [file] = await Promise.all([
        page.waitForEvent('download'),
        page.getByTestId('export-declarations').click(),
      ])
      const content = await (await file.createReadStream()).toArray()
      await file.delete()
      const savedHistory = JSON.parse(Buffer.concat(content).toString('utf8'))
      expect(savedHistory.verified).toBe(false)
      expect(savedHistory.declarations).toHaveLength(2)
      expect(savedHistory.questions[0].events).toHaveLength(4)
      expect(JSON.stringify(savedHistory)).not.toMatch(
        /demo-a|demo-b|myIntent|intentMicro|watching|"mine"/,
      )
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

test('filtering preserves original ranks and comparisons cannot select duplicate traders', async ({
  page,
}) => {
  const unexpected = guard(page)
  await page.goto('/v4/?scope=traders')
  const rows = page.getByTestId('trader-row')
  await page.getByTestId('filters').click()
  await page.getByTestId('positive').check()
  await expect(rows).toHaveCount(2)
  const input = page.getByLabel('搜索交易者或地址')
  await input.fill('atlas')
  await expect(rows).toHaveCount(1)
  await expect(rows.locator('.of-rank')).toContainText('2')
  await input.fill('')
  await page.getByTestId('comparable').check()
  await page.getByTestId('minimum').selectOption('5')
  await expect(rows).toHaveCount(0)
  await page.getByRole('button', { name: '清除搜索和筛选' }).click()
  await expect(rows).toHaveCount(4)
  await page.getByTestId('compare').click()
  const comparison = page.getByTestId('comparison')
  await expect(comparison.getByRole('columnheader')).toHaveCount(3)
  await expect(comparison).toContainText('+15.00%')
  await expect(
    page.getByTestId('pick-2').locator('option[value="poly-' + wallet(2) + '"]'),
  ).toBeDisabled()
  await page.getByTestId('pick-2').selectOption('poly-' + wallet(3))
  await expect(comparison.getByRole('columnheader')).toHaveCount(4)
  await expect(comparison).toContainText('成本不明')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(unexpected).toEqual([])
})

test('typing a new address does not transmit it; explicit lookup opens only a public detail', async ({
  page,
}) => {
  const unexpected = guard(page)
  const revealed: string[] = []
  page.on('request', (req) => {
    if (req.url().includes(wallet(5))) revealed.push(req.method())
  })
  await page.goto('/v4/?scope=traders&lang=en')
  const input = page.getByLabel('Trader or address')
  await input.fill(wallet(0))
  await expect(page.getByTestId('address-link')).toHaveCount(0)
  await input.fill(wallet(5))
  await expect(page.getByTestId('address-link')).toBeVisible()
  expect(revealed).toEqual([])
  await page.getByTestId('address-link').click()
  await expect(
    page.locator('a[href="https://polymarket.com/profile/' + wallet(5) + '"]').first(),
  ).toBeVisible()
  await expect(page.getByTestId('follow')).toHaveCount(0)
  await expect(page.getByTestId('watch')).toHaveCount(0)
  expect(revealed.length).toBeGreaterThan(0)
  expect(revealed.every((m) => m === 'GET')).toBe(true)
  expect(unexpected).toEqual([])
})

test('weekly sample paginates, searches and opens a reference on a narrow screen', async ({ page }) => {
  const unexpected = guard(page)
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto('/v4/?period=day&scope=traders')
  await page.getByTestId('scope-weekly').click()
  const rows = page.getByTestId('weekly-row')
  await expect(rows).toHaveCount(20)
  await expect(rows.first()).toContainText('Demo Pilot 01')
  await layout(page)
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(rows.first()).toContainText('Demo Pilot 21')
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(rows).toHaveCount(5)
  await expect(page.getByRole('button', { name: '下一页' })).toBeDisabled()
  await page.getByLabel('查找样本').fill('pilot 13')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Demo Pilot 13')
  await page.getByTestId('weekly-fixed').click()
  await expect(page.getByTestId('weekly')).toContainText('还没有固定样本')
  await page.getByTestId('weekly-live').click()
  await rows.first().click()
  await expect(page.getByTestId('period-week')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('follow')).toHaveCount(0)
  await layout(page)
  await page.goBack()
  await expect(rows).toHaveCount(20)
  expect(unexpected).toEqual([])
})

test('fixed sample separates missing data, confirmed drops and rises from the current board', async ({
  page,
}) => {
  const unexpected = guard(page)
  await page.setViewportSize({ width: 360, height: 800 })
  await page.route('**/api/v4/**weekly=1', async (route) => {
    const original = await route.fetch()
    const body = await original.json()
    body.weekly.current = null
    body.weekly.fixed = {
      asOf: 1780000000,
      rows: [501, null, 1, 4].map((platformRank, i) => ({
        address: wallet(i + 1),
        initialRank: i + 1,
        platformRank,
        standing: platformRank === null ? 'not_seen' : 'found',
        pnlMicro: platformRank === null ? null : i * 1000000000,
      })),
    }
    await route.fulfill({ response: original, json: body })
  })
  await page.goto('/v4/?scope=fixed')
  const rows = page.getByTestId('weekly-row')
  await expect(rows).toHaveCount(4)
  await page.getByRole('button', { name: '排名上升' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('首次 #3')
  await expect(rows).toContainText('+2')
  await page.getByRole('button', { name: '500 名后' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('501')
  await page.getByRole('button', { name: '本轮未见' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('首次 #2')
  await expect(rows.locator('strong')).toHaveText('—')
  await layout(page)
  await page.getByTestId('weekly-live').click()
  await expect(page.getByTestId('weekly')).toContainText('周榜暂时不可用')
  expect(unexpected).toEqual([])
})
