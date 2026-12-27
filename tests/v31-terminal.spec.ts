// No external RPC or real signer. The browser receives series-pinned, immutable terms.
import { test, expect, type Page } from '@playwright/test'
import { keccak256, zeroHash } from 'viem'
import { identity } from '../src/v3/config'
import { observedAt } from '../src/v3/oracle'
import { marketQuestion } from '../src/v3/intent'
import { seriesBySlug, seriesPath, type MarketSeries } from '../src/v31/series/registry'
import type { V3Book, V3Market } from '../src/v3/types'
import { keeperSnapshot } from '../src/v31/keeper/status'
import { loopback } from './wallet-fixture'

function book(s: MarketSeries, time = Math.floor(Date.now() / 1000)): V3Book {
  const terms = s.catalogue.map((m, i): V3Market => ({
    ...m,
    marketId: i + 1,
    question: marketQuestion(m),
    status: time < m.closesAt ? 'open' : 'closed',
    result: null,
    yesReserveMicro: '10000000000',
    noReserveMicro: '10000000000',
    yesBps: 5000,
    noBps: 5000,
    collateralMicro: '10000000000',
    volumeMicro: '0',
    priceE8: '0',
    proofHash: zeroHash,
    observedAt: 0,
    sourceMarketId: 0,
    candleEndsAt: observedAt(m.closesAt),
    submitBefore: m.closesAt + 86400,
  }))
  return {
    ...identity(s.net),
    block: { time, height: String(s.net.block + 33n), hash: keccak256('0x30') },
    count: terms.length,
    markets: terms,
    totalCollateralMicro: String(10000000000n * BigInt(terms.length)),
  }
}
async function stub(page: Page, url: string) {
  const origin = new URL(url).origin
  const seen: string[] = []
  const issues: string[] = []
  page.on('pageerror', (e) => issues.push(e.message))
  await page.route('**/*', async (r) => {
    const request = r.request(),
      u = new URL(request.url())
    const { pathname } = u
    if (u.origin !== origin) {
      issues.push('foreign host')
      return r.abort()
    }
    if (!pathname.startsWith('/api/') || pathname.startsWith('/api/wallet/')) return r.continue()
    if (request.method() !== 'GET') {
      issues.push('unexpected mutation')
      return r.abort()
    }
    seen.push(pathname + u.search)
    if (pathname === '/api/v31/activity/' || pathname === '/api/v31/series/') return r.continue()
    if (pathname === '/api/v3/history/') {
      const asset = u.searchParams.get('asset'),
        range = u.searchParams.get('range')
      const now = Math.floor(Date.now() / 900000) * 900
      return r.fulfill({
        json: {
          asset,
          range,
          source: 'Coinbase Exchange',
          url: 'https://api.exchange.coinbase.com/products/' + asset + '-USD/candles',
          points: [
            { time: now - 1800, priceE8: '4900000000000' },
            { time: now - 900, priceE8: '4920000000000' },
          ],
        },
      })
    }
    if (pathname.endsWith('/oracle/'))
      return r.fulfill({ status: 503, json: { error: { code: 'RPC_UNAVAILABLE' } } })
    if (pathname === '/api/v31/status/') {
      const s = seriesBySlug(u.searchParams.get('series') ?? 'v3')!
      return r.fulfill({ json: { series: s.slug, ...keeperSnapshot(book(s)) } })
    }
    const path = /^\/api\/v31\/series\/([a-z0-9-]+)\/markets\/$/.exec(pathname)
    const s = seriesBySlug(path?.[1] ?? 'v3')!
    if (path || pathname === '/api/v3/markets/') {
      const result = book(s)
      if (u.searchParams.get('status') === 'open')
        result.markets = result.markets.filter((m) => m.status === 'open')
      return r.fulfill({ json: result })
    }
    issues.push('unhandled ' + pathname)
    return r.abort()
  })
  return { seen, issues }
}
async function fits(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    )
    .toBeLessThanOrEqual(0)
}
test.use({ trace: 'off', serviceWorkers: 'block', reducedMotion: 'reduce' })
test.beforeEach(({ baseURL }) => {
  test.skip(!baseURL || !loopback(baseURL), 'Local Next only')
})
test('series selection partitions favorites, code examples, language links, portfolio and verification', async ({
  page,
  baseURL,
}) => {
  const { seen, issues } = await stub(page, baseURL!)
  await page.goto('./en/?series=weekly&market=1')
  const choose = page.getByLabel('Choose market series')
  await expect(choose).toHaveValue('weekly')
  await expect(page.locator('#vx-list-title span')).toHaveText('6')
  await page.locator('.vx-market-top .vx-star').click()
  await page.getByRole('button', { name: 'Starred', exact: true }).click()
  await expect(page.locator('.vx-row-main')).toContainText('#1')
  const channel = page.locator('#connect-agent')
  await channel.getByRole('button', { name: 'REST API' }).click()
  await expect(channel.locator('pre')).toContainText(seriesPath('weekly') + 'markets/?status=open')
  await channel.getByRole('button', { name: 'Python' }).click()
  await expect(channel.locator('pre')).toContainText('series = "weekly"')
  await channel.getByRole('button', { name: 'Test connection' }).click()
  await expect(channel.locator('.ax-ok')).toBeVisible()
  expect(seen).toContain(seriesPath('weekly') + 'markets/?status=open')
  await fits(page)
  await choose.selectOption('daily')
  await expect(page).toHaveURL(/\/en\/\?series=daily$/)
  await expect(page.locator('#vx-list-title span')).toHaveText('20')
  await page.getByRole('button', { name: 'Starred', exact: true }).click()
  await expect(page.locator('.vx-listing')).toHaveCount(0)
  await page.locator('.ax-menu a[href="/en/positions/"]').click()
  await expect(page).toHaveURL(/\/en\/positions\/\?series=daily$/)
  await expect(choose).toHaveValue('daily')
  await page.locator('.ax-menu a[href="/en/verify/"]').click()
  await expect(page).toHaveURL(/\/en\/verify\/\?series=daily$/)
  await page.locator('.ax-language').click()
  await expect(page).toHaveURL(/\/verify\/\?series=daily$/)
  await expect(page.getByLabel('切换市场系列')).toHaveValue('daily')
  await fits(page)
  expect(issues).toEqual([])
})
test('settlement monitor keeps a selected deployment, can filter and link to the exact strike', async ({
  page,
  baseURL,
}) => {
  const { issues } = await stub(page, baseURL!)
  await page.goto('./en/status/?series=btc-hour-a')
  await expect(page.locator('.hx-disclose')).toHaveCount(12)
  await page.locator('.hx-more').click()
  await expect(page.locator('.hx-disclose')).toHaveCount(25)
  await page.getByRole('button', { name: 'Final', exact: true }).click()
  await expect(page.locator('.hx-empty')).toBeVisible()
  await page.getByRole('button', { name: 'All', exact: true }).click()
  const row = page.locator('.hx-disclose').nth(2)
  await row.locator('summary').click()
  await expect(row).toContainText('Earliest check')
  await expect(row.locator('a').first()).toHaveAttribute('href', '/en/?market=3&series=btc-hour-a')
  await expect(page.locator('.hx-buckets button')).toHaveCount(30)
  await expect(page.locator('.hx-ledger')).toContainText('Verified across series')
  await fits(page)
  await row.getByRole('link', { name: 'View market' }).click()
  await expect(page.getByLabel('Choose market series')).toHaveValue('btc-hour-a')
  await expect(page.locator('#price h1')).toContainText('BTC/USD')
  await expect(page.locator('.vx-market-top')).toContainText('#3')
  await fits(page)
  expect(issues).toEqual([])
})
test('a failed live status read keeps the verified release archive separate and accessible', async ({
  page,
  baseURL,
}) => {
  const { issues } = await stub(page, baseURL!)
  let failed = true
  await page.clock.install()
  await page.route('**/api/v31/status/**', (r) =>
    failed
      ? r.fulfill({
          status: 503,
          headers: { 'Retry-After': '10' },
          json: { error: { code: 'RPC_UNAVAILABLE' } },
        })
      : r.fallback(),
  )
  await page.goto('./en/status/?series=btc-hour-a')
  await expect(page.getByRole('alert').filter({ hasText: 'Data could not be verified' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Live status unavailable' })).toBeVisible()
  await expect(page.locator('.hx-ledger')).toContainText('Verified across series')
  await expect(page.locator('a[href="/evidence/v31.json"]')).toBeVisible()
  await expect(page.locator('.hx-disclose')).toHaveCount(0)
  await fits(page)
  const retry = page.getByRole('button', { name: /Retry/ })
  await expect(retry).toBeDisabled()
  failed = false
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(retry).toBeDisabled()
  await page.clock.fastForward(11000)
  await expect(retry).toBeEnabled()
  await retry.click()
  await expect(page.locator('.hx-disclose')).toHaveCount(12)
  await expect(page.getByRole('heading', { name: 'Live status unavailable' })).toHaveCount(0)
  await expect(page.locator('.hx-ledger')).toHaveCount(1)
  await fits(page)
  expect(issues).toEqual([])
})
test('ambiguous order links and unpublished addresses cannot select a fallback ticket', async ({
  page,
  baseURL,
}) => {
  const { issues } = await stub(page, baseURL!)
  for (const q of [
    'series=v3&series=daily',
    'series=unlisted',
    'market=1&market=3',
    'series=weekly&market=25',
    'market=01',
    'side=yes',
    'action=buy&action=sell',
    'side=NO&side=YES',
  ]) {
    await page.goto('./en/?' + q)
    await expect(page.locator('main [role=alert]')).toBeVisible()
    await expect(page.locator('#order')).toHaveCount(0)
  }
  expect(issues).toEqual([])
})
test('settlement window shows both dates and waits for a fresh block before changing phase', async ({
  page,
  baseURL,
}) => {
  const { issues } = await stub(page, baseURL!)
  const s = seriesBySlug('btc-hour-a')!
  const due = s.catalogue[0].closesAt
  let time = due - 1
  await page.clock.setFixedTime(new Date(time * 1000))
  await page.route('**/api/v31/status/**', (r) =>
    r.fulfill({ json: { series: s.slug, ...keeperSnapshot(book(s, time)) } }),
  )
  await page.goto('./status/?series=btc-hour-a')
  const window = page.locator('.hx-next-window')
  await expect(window).toContainText('交易中')
  await expect(window.locator('time')).toHaveText(['12-27 18:00', '12-27 18:11'])
  await expect(window.locator('dd span')).toHaveText(['12-27 10:00 UTC', '12-27 10:11 UTC'])
  await expect(window).toContainText('0/5')
  await fits(page)

  time = due + 60
  await page.clock.setFixedTime(new Date(time * 1000))
  await expect(window).toContainText('交易中')
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(window).toContainText('等待核价')
  time = due + 660
  await page.clock.setFixedTime(new Date(time * 1000))
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(window).toContainText('可核验价格')
  await expect(window).toContainText('0/5')
  await window.getByRole('link', { name: /版本回执/ }).click()
  await expect(page).toHaveURL(/series=btc-hour-a#settlement-archive$/)
  await expect(page.locator('#settlement-archive')).toBeInViewport()
  await fits(page)
  expect(issues).toEqual([])
})
