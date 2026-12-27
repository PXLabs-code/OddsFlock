/**
 * Opt-in check of the anonymous connection guide. Restrict MCP to tool discovery,
 * the published registry, markets and a single-share quote. No wallet provider.
 */
import assert from 'node:assert/strict'
import { chromium, firefox, webkit, expect } from '@playwright/test'
import { published, mcpPath } from '../src/agents/protocol'
import type { V3Quote } from '../src/v3/types'

const discover = ['server/discover', 'tools/list']
const reads = ['v31_list_series', 'v3_list_markets', 'v3_get_quote']
const weekly = '/api/v31/series/weekly/'

async function main() {
  assert.deepEqual(process.argv.slice(2), ['--live'], 'Pass --live to check the public guide')
  const engine =
    process.env.PX_BROWSER === 'webkit'
      ? webkit
      : process.env.PX_BROWSER === 'firefox'
        ? firefox
        : chromium
  const browser = await engine.launch({
    executablePath: engine === chromium ? process.env.CHROMIUM_PATH : undefined,
  })
  try {
    for (const width of [360, 1440]) {
      const en = width === 1440
      const home = en ? '/en/' : '/'
      const other = en ? '/' : '/en/'
      const context = await browser.newContext({
        serviceWorkers: 'block',
        acceptDownloads: false,
        viewport: { width, height: en ? 960 : 844 },
        hasTouch: !en,
        isMobile: !en && engine !== firefox,
        locale: en ? 'en-US' : 'zh-CN',
        reducedMotion: 'reduce',
      })
      try {
        const errors: string[] = []
        const calls: string[] = []
        const quotes: V3Quote[] = []
        let restQuotes = 0
        await context.route('**/*', async (route) => {
          const req = route.request()
          const url = new URL(req.url())
          if (url.origin === published) {
            if (
              req.method() === 'GET' &&
              !url.pathname.startsWith('/api/wallet') &&
              !url.pathname.startsWith('/api/v4')
            ) {
              if (url.pathname === weekly + 'quote/') restQuotes++
              return route.continue()
            }
            if (req.method() === 'POST' && !url.search) {
              if (
                url.pathname === '/api/wallet/' &&
                req.postData() === JSON.stringify({ action: 'session' })
              )
                return route.continue()
              if (url.pathname === mcpPath) {
                const body = req.postDataJSON()
                const method = body?.method
                const name = body?.params?.name
                const args = body?.params?.arguments
                if (body?.jsonrpc === '2.0') {
                  if (discover.includes(method)) {
                    calls.push(method)
                    return route.continue()
                  }
                  if (
                    method === 'tools/call' &&
                    reads.includes(name) &&
                    (name === reads[0] || args?.series === 'weekly') &&
                    (name !== reads[2] ||
                      (args.side === 'YES' && args.action === 'buy' && args.shares === 1))
                  ) {
                    calls.push(name)
                    return route.continue()
                  }
                }
              }
            }
          }
          errors.push('Unexpected request blocked')
          return route.abort()
        })
        await context.addInitScript(() => {
          for (const name of ['eip6963:requestProvider', 'securitypolicyviolation'])
            window.addEventListener(name, () => sessionStorage.setItem('incident', name))
        })
        const page = await context.newPage()
        page.setDefaultTimeout(26000)
        page.on('pageerror', () => errors.push('Uncaught page error'))
        const verify = async (stage: string) => {
          await expect(page.locator('.top-wallet')).toHaveAttribute('data-blocked', 'true')
          const result = await page.evaluate(async () => {
            await document.fonts.ready
            const root = document.documentElement
            return [root.scrollWidth - root.clientWidth, sessionStorage.getItem('incident')]
          })
          assert.deepEqual(result, [0, null], stage)
          assert.deepEqual(errors, [])
          console.log(engine.name(), width, stage, 'OK')
        }
        const response = await page.goto(published + home + '?series=weekly', {
          waitUntil: 'domcontentloaded',
        })
        assert.equal(response?.status(), 200)
        await expect(page.locator('.vx-series-select select')).toHaveValue('weekly')
        await page.locator('.vx-connect').click()
        const panel = page.locator('#connect-agent')
        await expect(panel.locator('.ax-section-title a')).toHaveAttribute(
          'href',
          home + 'docs/?series=weekly',
        )
        for (const name of ['MCP', 'REST API', 'TypeScript', 'Python']) {
          await panel.getByRole('button', { name, exact: true }).click()
          await panel.locator('.ax-connection .ax-secondary').click()
          const status = panel.locator('.ax-channel-note .ax-ok')
          await expect(status).toBeVisible({ timeout: 15000 })
          await expect(status).toContainText(
            name === 'MCP' ? /20 (tools|个工具)/ : /\d+ (markets|个市场)/,
          )
          await verify('connection ' + name)
        }
        await expect(panel.locator('a.vx-python')).toHaveAttribute(
          'href',
          home + 'docs/?series=weekly#series',
        )
        assert.deepEqual(calls, discover)
        await page.locator('.ax-menu a[href$="/docs/"]').click()
        const select = page.locator('.v3-pick select')
        await expect(select).toBeEnabled()
        await expect(select).toHaveValue('weekly')
        await expect(page).toHaveURL(published + home + 'docs/?series=weekly')
        await expect(page.locator('[data-wallet-paused]')).toBeVisible()
        await expect(page.locator('#workflow .v3-steps li')).toHaveCount(4)
        await expect(page.locator('article')).not.toContainText(
          /确认与签名|Review and sign|查看 V2 下单|View the V2 trading/,
        )
        await expect(
          page.locator(
            'a[href$="forecast-guide.md"], #v3_prepare_transaction .ax-example, #prepare_transaction .ax-example',
          ),
        ).toHaveCount(0)
        await expect(page.locator('#v3_get_quote .ax-doc-path code')).toHaveText(weekly + 'quote/')
        await expect(page.locator('#v3_get_quote .ax-example pre')).toContainText(weekly + 'quote/')
        assert.deepEqual(calls, discover)
        assert.equal(restQuotes, 0)
        await verify('weekly read-only guide')
        await page.getByRole('button', { name: /检查接口|Check APIs/ }).click()
        await expect(page.locator('article [role=status]')).toContainText(/20 .*MCP.*8 .*V3/, {
          timeout: 26000,
        })
        assert.deepEqual(calls, [...discover, ...discover])
        await verify('tool directory')
        for (const tab of ['MCP', 'cURL']) {
          await page.locator('.v3-sample').getByRole('button', { name: tab, exact: true }).click()
          await expect(page.locator('.v3-preview')).toHaveCount(0)
          await page.locator('.v3-pick button').click()
          await expect(page.locator('.v3-preview strong')).toContainText('1 YES', { timeout: 26000 })
          const quote = JSON.parse((await page.locator('.v3-data pre').textContent()) as string)
          assert.equal(quote.series, 'weekly')
          assert.equal(quote.side, 'YES')
          assert.equal(quote.action, 'buy')
          assert.equal(quote.shares, 1)
          assert(BigInt(quote.amountMicro) > 0n && quote.deadline > Date.now() / 1000)
          quotes.push(quote)
          await verify(tab + ' weekly #' + quote.marketId + ' 1 YES ' + quote.amountMicro + ' Micro')
        }
        const [mcp, rest] = quotes
        if (
          mcp.marketId === rest.marketId &&
          mcp.yesReserveMicro === rest.yesReserveMicro &&
          mcp.noReserveMicro === rest.noReserveMicro
        )
          assert.equal(rest.amountMicro, mcp.amountMicro)
        await select.selectOption('daily')
        await expect(page.locator('.v3-preview')).toHaveCount(0)
        await expect(page.locator('#v3_get_quote .ax-doc-path code')).toHaveText(
          '/api/v31/series/daily/quote/',
        )
        await expect(page).toHaveURL(published + home + 'docs/?series=daily')
        await verify('switch series clears quote')
        await page.locator('.ax-language').click()
        await expect(page).toHaveURL(published + other + 'docs/?series=daily')
        // The static default is also daily. Wait for the URL to be applied
        // and the stylesheet to load before checking layout and switching again.
        await expect(select).toBeEnabled()
        await page.waitForLoadState('load')
        await expect(select).toHaveValue('daily')
        await expect(page.locator('.v3-preview')).toHaveCount(0)
        await verify('switch language keeps series')
        await select.selectOption('weekly')
        await page.locator('.ax-menu a').first().click()
        await expect(page.locator('.vx-series-select select')).toHaveValue('weekly')
        assert.deepEqual(calls, [...discover, ...discover, ...reads])
        assert.equal(restQuotes, 1)
        await verify('return to weekly market')
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message.slice(0, 400) : 'Guide check failed')
  process.exitCode = 1
})
