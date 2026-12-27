// Production smoke tests with a fresh, anonymous context and the actual HTTP handlers.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium, webkit, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { published } from '../src/agents/protocol'
import { seriesBySlug } from '../src/v31/series/registry'

const base = new URL(process.env.PX_URL || published)
assert.ok(base.origin === published || base.hostname === '127.0.0.1' || base.hostname === 'localhost')
const out = process.env.PX_SCREEN_DIR
const cases = [
  ['terminal', '/?series=weekly', '.vx-market h1'],
  ['leaderboard', '/agents/?scope=internal', '.hx-agent-row.hx-row-link'],
  ['profile', '/en/agents/?scope=internal&id=s01', '.hx-curve'],
  ['public', '/agents/', '.hx-table-head'],
  [
    'forecast',
    '/en/agents/?publish=1&series=weekly',
    base.origin === published ? '[data-wallet-paused]' : '.hx-form',
  ],
  ['wallet', '/delegate/', '.hx-address'],
  [
    'drill',
    '/en/delegate/?series=btc-hour-a&wallet=0xC977CEfeE019D52f67f64E8875b40EDa71deD058',
    '.hx-stats',
  ],
  ['status', '/status/?series=btc-hour-a', '.hx-status-row'],
  ['weekly', '/en/status/?series=weekly', '.hx-status-row'],
  ['docs', '/en/docs/', 'h1'],
  ['pilot', '/docs/#wallet-sdk', '#wallet-sdk h3'],
] as const
const widths = process.env.PX_SCREEN_WIDTHS?.split(',').map(Number) ?? [1440, 390]
const filter = process.env.PX_SCREEN_CASES?.split(',')
async function main() {
  const errors: string[] = []
  const browser =
    process.env.PX_BROWSER === 'webkit'
      ? await webkit.launch()
      : await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' })
  try {
    for (const width of widths) {
      const phone = width < 600
      const ctx = await browser.newContext({
        viewport: { width, height: phone ? 844 : 960 },
        hasTouch: phone,
        isMobile: phone,
        locale: 'zh-CN',
        reducedMotion: 'reduce',
        deviceScaleFactor: 1,
      })
      const page = await ctx.newPage()
      page.setDefaultTimeout(24000)
      page.on('pageerror', (e) => errors.push(e.message.slice(0, 150)))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text().slice(0, 160))
      })
      if (process.env.PX_DARK === '1')
        await page.addInitScript(() => localStorage.setItem('px-theme', 'dark'))
      for (const [id, path, ready] of cases) {
        if (filter && !filter.includes(id)) continue
        const message = [String(width), id]
        try {
          const r = await page.goto(base.origin + path, { waitUntil: 'domcontentloaded' })
          assert.equal(r?.status(), 200)
          assert.equal(page.url(), base.origin + path)
          await expect(page.locator(ready).first()).toBeVisible({ timeout: 24000 })
          if (base.origin === published) {
            await expect(page.locator('.ax-head .top-wallet')).toHaveAttribute('data-blocked', 'true')
            if (id === 'forecast') await expect(page.locator('.hx-form')).toHaveCount(0)
          }
          if (id === 'terminal')
            await expect(page.locator('#vx-list-title span')).toHaveText(
              String(seriesBySlug('weekly')?.catalogue.length),
            )
          if (id === 'pilot') {
            const section = page.locator('#wallet-sdk')
            await expect(section.locator('pre').first()).toHaveText(
              'python3 -I -B oddsflock.py check BTC',
            )
            await section.locator('summary').first().click()
            await section.locator('summary').last().click()
            await expect(section.locator('pre').last()).toContainText('inspectSettlement')
            await section.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }))
          }
          if (id === 'leaderboard') await expect(page.locator('.hx-stats')).toContainText('10,400')
          if (id === 'status' || id === 'weekly')
            await expect(page.locator('.hx-buckets button')).toHaveCount(30)
          if (id === 'profile') await expect(page.locator('.hx-chart')).toBeVisible()
          await page.evaluate(() => document.fonts.ready)
          const broken = await page.evaluate(() => {
            const w = document.documentElement.clientWidth
            const problems =
              document.documentElement.scrollWidth > w
                ? ['viewport +' + (document.documentElement.scrollWidth - w)]
                : []
            for (const el of document.querySelectorAll<HTMLElement>(
              'main :is(.hx-agent-row,.hx-status-row,.hx-replay-row,.hx-tabs,.hx-stats>div,.hx-heading,.hx-table-head,.hx-facts,.hx-address,.hx-row-tools,.vx-switch,.vx-card)',
            )) {
              const rect = el.getBoundingClientRect()
              if (
                rect.width &&
                (rect.left < -1 || rect.right > w + 1 || el.scrollWidth > el.clientWidth + 2)
              )
                problems.push(el.className + ' excess ' + (el.scrollWidth - el.clientWidth))
            }
            return problems.slice(0, 8)
          })
          if (broken.length) errors.push([...message, ...broken].join(' '))
          if (process.env.PX_AXE === '1') {
            const a = await new AxeBuilder({ page })
              .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
              .analyze()
            for (const e of a.violations)
              errors.push(
                [
                  ...message,
                  e.id,
                  JSON.stringify(e.nodes.slice(0, 2).map((n) => [n.target, n.failureSummary])),
                ].join(' '),
              )
          }
          console.log(...message, 'ready', broken)
        } catch (e) {
          errors.push([...message, e instanceof Error ? e.message.slice(0, 250) : 'unknown'].join(' '))
        }
        if (out)
          await page.screenshot({ path: join(out, id + '-' + width + '.png'), animations: 'disabled' })
      }
      await ctx.close()
    }
  } finally {
    await browser.close()
  }
  if (errors.length) {
    console.error([...new Set(errors)].join('\n'))
    process.exitCode = 1
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
