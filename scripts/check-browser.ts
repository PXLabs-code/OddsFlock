// Anonymous, read-only smoke tests against the published deployment or local production build.
// No account fixture, transaction signer, RPC interception or saved browser session.
import assert from 'node:assert/strict'
import { chromium, expect, webkit } from '@playwright/test'
import { mcpPath, published } from '../src/agents/protocol'
import { vibenet } from '../src/eth/deployment'

async function main() {
  const target = new URL(process.env.PX_URL || published)
  assert.ok(target.origin === published || ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))
  assert.ok(['http:', 'https:'].includes(target.protocol))
  const browser =
    process.env.PX_BROWSER === 'webkit'
      ? await webkit.launch({ headless: true })
      : await chromium.launch({
          headless: true,
          executablePath: process.env.CHROMIUM_PATH || undefined,
        })
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 960 },
        hasTouch: width === 390,
        isMobile: width === 390,
        locale: 'zh-CN',
      })
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.name))
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text().slice(0, 120))
      })
      page.setDefaultTimeout(30_000)
      const home = await page.goto(target.origin + '/', { waitUntil: 'domcontentloaded' })
      assert.equal(home?.status(), 200)
      assert.equal(page.url(), target.origin + '/')
      await expect(page.locator('.ax-status.ready')).toHaveCount(1, { timeout: 25_000 })
      await expect(page.locator('.ax-channel pre')).toContainText(target.origin + mcpPath)
      await page.locator('.ax-connection .ax-secondary').click()
      await expect(page.locator('.ax-channel-note .ax-ok')).toContainText('7', { timeout: 20_000 })
      await page.getByRole('button', { name: '获取链上报价' }).click()
      const dialog = page.locator('dialog.ax-response[open]')
      await expect(dialog).toBeVisible({ timeout: 20_000 })
      const quote = JSON.parse((await dialog.locator('pre').textContent()) || '{}')
      assert.ok(BigInt(quote.amountWei) > 0n)
      assert.equal(quote.side, 'YES')
      await dialog.locator('.ax-icon').click()
      await page.locator('.ax-menu a[href*="/web3/receipts/"]').click()
      await page.locator('.et-examples a').first().click()
      await expect(page).toHaveURL(new RegExp('hash=' + vibenet.rounds[0] + '$'))
      await expect(page.locator('.et-found h2.ax-ok')).toBeVisible({ timeout: 28_000 })
      await expect(page.locator('.et-found')).toContainText('0.01 ETH')
      await expect(page.locator('.et-found a[href*="receipt/"]')).toHaveAttribute(
        'href',
        '/api/v1/receipt/?hash=' + vibenet.rounds[0],
      )
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      assert.equal(
        (await context.cookies()).some((cookie) => cookie.name.includes('px-wallet')),
        false,
      )
      assert.deepEqual(errors, [])
      console.log({
        width,
        tools: 7,
        market: quote.marketId,
        amountWei: quote.amountWei,
        receipt: 'verified',
      })
      await context.close()
    }
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
