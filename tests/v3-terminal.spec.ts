import { expect, test, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { attachBrowserEvm } from './v3-harness/browser-evm'
import { catalogue } from '../src/v3/catalogue'
import { oracleOpen, oracleClose } from './v3-oracle-fixture'
import { loopback } from './wallet-fixture'
test.use({ serviceWorkers: 'block', reducedMotion: 'reduce', trace: 'off' })
test.beforeEach(async ({ baseURL }) => {
  test.skip(!baseURL || !loopback(baseURL), 'Dummy wallet is only valid on loopback')
})
async function layout(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(0)
  const results = await new AxeBuilder({ page })
    .include('.ax')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect(results.violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([])
}
test('V3 terminal is navigable by keyboard and touch, keeps favorites, switches ranges and never auto signs', async ({
  page,
}) => {
  test.setTimeout(110000)
  const chain = await attachBrowserEvm(page)
  try {
    const priceRanges = new Set<string>()
    await page.route('**/api/v3/history/**', async (route) => {
      const req = new URL(route.request().url())
      const asset = req.searchParams.get('asset'),
        range = req.searchParams.get('range')!
      priceRanges.add(range)
      const points = [...oracleOpen, ...oracleClose]
        .filter((o) => o.asset === asset)
        .map((o) => ({ time: o.observedAt, priceE8: o.priceE8 }))
      await route.fulfill({
        json: {
          asset,
          range,
          source: 'Coinbase Exchange',
          url: 'https://api.exchange.coinbase.com/products/' + asset + '-USD/candles',
          points,
        },
      })
    })
    const i = catalogue.findIndex(
      (m, j) => j > 1 && m.asset === 'BTC' && m.closesAt > Date.now() / 1000 + 240,
    )
    expect(i).toBeGreaterThan(1)
    const id = i + 1
    await page.goto('/en/?market=' + id + '&action=buy&side=YES&auto=true')
    const slider = page.getByRole('slider')
    await expect(slider).toBeVisible({ timeout: 25000 })
    await slider.focus()
    await slider.press('Home')
    await expect(slider).toHaveAttribute('aria-valuenow', '0')
    await slider.press('End')
    await expect(slider).toHaveAttribute('aria-valuenow', '1')
    await layout(page)
    for (const label of ['1W', '1M']) {
      await page.getByRole('button', { name: label, exact: true }).click()
      await expect(slider).toBeVisible()
    }
    expect([...priceRanges]).toEqual(['1D', '1W', '1M'])
    await page.locator('.vx-market-top .vx-star').click()
    await page.getByRole('button', { name: 'Starred', exact: true }).click()
    await expect(page.locator('.vx-listing')).toHaveCount(1)
    await page.reload()
    await page.getByRole('button', { name: 'Starred', exact: true }).click()
    await expect(page.locator('.vx-row-main')).toContainText('#' + id)
    const lookup = page.getByRole('searchbox')
    await lookup.fill('missing')
    await expect(page.getByText('No matching markets.')).toBeVisible()
    await page.getByRole('button', { name: 'Clear search' }).click()
    await page.getByRole('button', { name: 'Open', exact: true }).click()
    await lookup.fill('eth')
    const markets = page.locator('.vx-listing')
    await expect(markets.first()).toContainText('ETH')
    await page.getByRole('combobox', { name: 'Sort' }).selectOption('probability')
    const selected = await markets.first().locator('small').first().innerText()
    await markets.first().locator('button[data-side="NO"]').click()
    await expect(page.locator('#price h1')).toContainText('ETH/USD')
    await expect(page.locator('#order [data-side=NO]')).toHaveAttribute('aria-pressed', 'true')
    await expect(page).toHaveURL(new RegExp('market=' + selected.match(/\d+/)?.[0] + '&side=NO'))
    const input = page.locator('#vx-shares')
    await input.fill('0')
    await expect(page.locator('#order .vx-warning')).toBeVisible()
    await input.fill('5')
    await expect(page.locator('#order .vx-warning')).toHaveCount(0)
    await expect(page.locator('#order .vx-summary')).toContainText('5 pxUSDC')
    await page.locator('.vx-mode button').last().click()
    await expect(page.locator('#order .vx-summary')).toContainText('Est. proceeds')
    await page.locator('summary').first().click()
    await expect(page.locator('.vx-rules')).toContainText('1%')
    await page.locator('.ax-prefs button.ax-icon').click()
    await expect(page.locator('html')).toHaveClass(/dark/)
    await layout(page)
    await page.locator('.ax-language').click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await expect(page.locator('#price h1')).toContainText('ETH/USD')
    await expect(page.locator('#order [data-side=NO]')).toHaveAttribute('aria-pressed', 'true')
    await page.goto('/verify/')
    await page.locator('.vx-verify input').fill('0xab')
    await page.locator('.vx-verify button').click()
    await expect(page.getByRole('main').getByRole('alert')).toBeVisible()
    await layout(page)
    expect(chain.wallet.calls).toEqual([])
    expect(chain.sent).toEqual([])
    expect(chain.failures).toEqual([])
  } finally {
    await chain.stop()
  }
})
test('V3 outages retain immutable terms and agent access without showing executable prices', async ({
  page,
}) => {
  await page.route('**/api/v3/markets/**', (r) =>
    r.fulfill({ status: 503, json: { error: { code: 'RPC_UNAVAILABLE' } } }),
  )
  await page.goto('/markets/')
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible()
  await expect(page.locator('.vx-details .vx-sample')).toHaveCount(catalogue.length)
  await expect(page.locator('#order')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'v3_get_quote', exact: true })).toHaveAttribute(
    'href',
    '/docs/#v3_get_quote',
  )
  await layout(page)
})
