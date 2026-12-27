// Anonymous, read-only smoke tests against the published deployment or local production build.
// No account fixture, transaction signer, RPC interception or saved browser session.
import assert from 'node:assert/strict'
import AxeBuilder from '@axe-core/playwright'
import { chromium, expect, webkit } from '@playwright/test'
import { mcpPath, published } from '../src/agents/protocol'
import { examples } from '../src/v3/examples'
import { catalogue } from '../src/v3/catalogue'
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
      page.on('pageerror', (error) => errors.push(error.name + ' ' + error.message.slice(0, 220)))
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text().slice(0, 120))
      })
      page.setDefaultTimeout(30_000)
      const home = await page.goto(target.origin + '/', { waitUntil: 'domcontentloaded' })
      assert.equal(home?.status(), 200)
      assert.equal(page.url(), target.origin + '/')
      await expect(page.locator('main .vx-market h1')).toBeVisible({ timeout: 36_000 })
      await expect(page.locator('main .vx-plot')).toBeVisible({ timeout: 30_000 })
      await expect(page.locator('#vx-list-title span')).toHaveText(String(catalogue.length))
      await expect(page.locator('#order .vx-summary')).toContainText('pxUSDC')
      await page.locator('#vx-shares').fill('1.5')
      await expect(page.locator('#order .vx-warning')).toBeVisible()
      await page.locator('#vx-shares').fill('100')
      await expect(page.locator('#order .vx-warning')).not.toBeVisible()
      await page.locator('.vx-sides [data-side="NO"]').click()
      await expect(page.locator('.vx-sides [data-side="NO"]')).toHaveAttribute('aria-pressed', 'true')
      await page.locator('.vx-sides [data-side="YES"]').click()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      if (
        process.env.PX_SAVE_UI === '1' &&
        target.origin === published &&
        process.env.PX_BROWSER !== 'webkit'
      ) {
        await page.mouse.move(1, 1)
        await page.evaluate(async () => {
          window.scrollTo(0, 0)
          await document.fonts.ready
        })
        await page.screenshot({ path: 'docs/home-' + width + '.png', animations: 'disabled' })
      }
      await expect(page.locator('.ax-channel pre')).toContainText(target.origin + mcpPath)
      await page.locator('.ax-connection .ax-secondary').click()
      await expect(page.locator('.ax-channel-note .ax-ok')).toContainText('20', { timeout: 20_000 })
      await page.locator('.ax-menu a[href="/verify/"]').click()
      const sample =
        examples.find((e) => e.action === 'settle') || examples.find((e) => e.action === 'buy')
      assert(sample)
      await page.locator('.vx-verify input').fill(sample.hash)
      await page.locator('.vx-verify button').click()
      await expect(page.locator('.vx-proof h2.vx-win')).toBeVisible({ timeout: 32000 })
      await expect(page.locator('.vx-proof a[href*="receipt/"]')).toHaveAttribute(
        'href',
        '/api/v3/receipt/?hash=' + sample.hash,
      )
      if (sample.action === 'settle') {
        await expect(page.locator('.vx-feed-price')).toHaveCount(3, { timeout: 16000 })
        await expect(page.locator('.vx-proof')).toContainText('$49,176.93')
        await expect(page.locator('.vx-proof')).toContainText('YES')
        const accessibility = await new AxeBuilder({ page })
          .include('.vx-proof')
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze()
        assert.deepEqual(
          accessibility.violations.map((r) => [r.id, r.nodes.map((n) => n.target)]),
          [],
        )
        const warning = page.locator('.vx-revision[data-revised]')
        await expect(warning).toContainText('$49,170.28')
        await expect(warning).toContainText('$49,171.82')
        await expect(warning.locator('a')).toHaveAttribute('href', '/api/v3/recheck/?marketId=1')
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
        if (
          process.env.PX_SAVE_UI === '1' &&
          target.origin === published &&
          process.env.PX_BROWSER !== 'webkit'
        ) {
          await page.mouse.move(1, 1)
          await page.evaluate(() => window.scrollTo(0, 0))
          // A viewport as tall as the page keeps the fixed mobile navigation
          // at the bottom of the capture instead of obscuring a venue price.
          const view = page.viewportSize()!
          const height = await page.evaluate(() => document.documentElement.scrollHeight)
          await page.setViewportSize({ width, height })
          await page.screenshot({
            path: 'docs/verification-' + width + '.png',
            animations: 'disabled',
          })
          await page.setViewportSize(view)
        }
        if (width === 390) {
          await warning.locator('button').click()
          await expect(warning.locator('[role="status"]')).toContainText('胜负一致', { timeout: 24_000 })
        }
        const second = examples.find((e) => e.action === 'settleShared')
        assert(second)
        await page.locator('.vx-sample[href*="' + second.hash + '"]').click()
        await expect(page).toHaveURL(target.origin + '/verify/?hash=' + second.hash)
        await expect(page.locator('.vx-proof h2.vx-win')).toBeVisible({ timeout: 32000 })
        await expect(page.locator('.vx-proof')).toContainText('NO')
        await expect(page.locator('.vx-feed-price')).toHaveCount(3, { timeout: 18000 })
        await expect(warning.locator('a')).toHaveAttribute('href', '/api/v3/recheck/?marketId=2')
        const claim = examples.find((e) => e.action === 'claim')
        assert(claim)
        await page.locator('.vx-sample[href*="' + claim.hash + '"]').click()
        await expect(page.locator('.vx-proof h2.vx-win')).toBeVisible({ timeout: 32000 })
        await expect(page.locator('.vx-proof')).toContainText('40 pxUSDC')
      }
      await page.getByRole('combobox', { name: '切换市场系列' }).selectOption('eth-v2')
      await expect(page).toHaveURL(target.origin + '/eth/')
      await expect(page.locator('.ax-status.ready')).toHaveCount(1, { timeout: 28_000 })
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
        tools: 20,
        v3Receipt: sample.hash,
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
