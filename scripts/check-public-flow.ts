/**
 * Read-only release smoke test. Fresh profile, no extensions, no real wallets,
 * no form submissions, no saved browser state and no off-site traffic.
 */
import assert from 'node:assert/strict'
import { chromium, firefox, webkit, expect, type Locator } from '@playwright/test'
import { published } from '../src/agents/protocol'

async function main() {
  assert.deepEqual(
    process.argv.slice(2),
    ['--live'],
    'Pass --live to check the official read-only release',
  )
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
    for (const width of [1440, 390, 360, 320]) {
      const mobile = width < 600
      const context = await browser.newContext({
        serviceWorkers: 'block',
        acceptDownloads: false,
        viewport: { width, height: mobile ? 844 : 960 },
        hasTouch: mobile,
        isMobile: mobile && engine !== firefox,
        locale: 'zh-CN',
        reducedMotion: 'reduce',
      })
      try {
        const errors: string[] = []
        let reads = 0
        await context.route('**/*', async (route) => {
          const req = route.request()
          const url = new URL(req.url())
          const session =
            url.pathname === '/api/wallet/' &&
            !url.search &&
            req.method() === 'POST' &&
            req.postData() === JSON.stringify({ action: 'session' })
          if (
            url.origin !== published ||
            (!session && req.method() !== 'GET') ||
            url.pathname.startsWith('/api/v4') ||
            (url.pathname.startsWith('/api/wallet') && !session)
          ) {
            errors.push('Unexpected request blocked')
            return route.abort()
          }
          return route.continue()
        })
        await context.addInitScript(() => {
          window.addEventListener('eip6963:requestProvider', () =>
            sessionStorage.setItem('unexpected-discovery', '1'),
          )
          window.addEventListener('securitypolicyviolation', () =>
            sessionStorage.setItem('unexpected-csp', '1'),
          )
        })
        const page = await context.newPage()
        page.setDefaultTimeout(20_000)
        page.on('pageerror', () => errors.push('Uncaught page error'))
        page.on('response', (response) => {
          if (response.url() === published + '/api/wallet/') {
            if (response.status() === 200) reads++
            else errors.push('Session check failed')
          }
        })
        const go = async (path: string) => {
          const res = await page.goto(published + path, { waitUntil: 'domcontentloaded' })
          assert.equal(res?.status(), 200, path)
          assert.equal(page.url(), published + path)
          await expect(page.locator('.top-wallet')).toHaveAttribute('data-blocked', 'true')
        }
        const clearSearch = async (field: Locator) => {
          const clear = page.locator('.ax-search-clear')
          await expect(clear.locator('svg')).toBeVisible()
          const box = await clear.boundingBox()
          assert(box && box.width >= 44 && box.height >= 44, 'Small search reset target')
          if (mobile) await clear.tap()
          else await clear.click()
          await expect(field).toHaveValue('')
          await expect(field).toBeFocused()
        }
        const check = async (stage: string) => {
          await expect(page.locator('.top-wallet')).toHaveAttribute('data-blocked', 'true')
          await expect(
            page.getByRole('button', {
              name: /钱包登录|签名并公开|Connect wallet|Sign in with wallet|Sign and publish/i,
            }),
          ).toHaveCount(0)
          const info = await page.evaluate(async () => {
            await document.fonts.ready
            const root = document.documentElement
            return {
              spill: root.scrollWidth - root.clientWidth,
              discovery: sessionStorage.getItem('unexpected-discovery'),
              csp: sessionStorage.getItem('unexpected-csp'),
            }
          })
          assert.deepEqual(info, { spill: 0, discovery: null, csp: null }, stage + ' at ' + width)
          assert.deepEqual(errors, [])
          console.log(engine.name(), width, stage, 'OK')
        }

        await go('/markets/')
        await expect(page.locator('.vx-market h1')).toBeVisible()
        await expect.poll(() => reads).toBeGreaterThan(0)
        const search = page.getByRole('searchbox', { name: '搜索市场' })
        await expect(page.locator('.ax-menu a[href="/positions/"]')).toHaveCount(0)
        await expect(page.locator('.ax-menu a[href="/status/"]')).toBeVisible()
        await search.fill('no-such-market')
        await expect(page.locator('.vx-list .vx-empty')).toBeVisible()
        await search.press('Escape')
        await expect(search).toHaveValue('')
        await search.fill('BTC')
        await expect(page.locator('.vx-listing').first()).toContainText('BTC')
        await clearSearch(search)
        const star = page.locator('.vx-list .vx-star').first()
        await expect(star).toHaveAttribute('aria-pressed', 'false')
        const favorite = await star.getAttribute('aria-label')
        await star.click()
        await expect(star).toHaveAttribute('aria-pressed', 'true')
        await page.reload({ waitUntil: 'domcontentloaded' })
        await page.locator('.vx-list').getByRole('button', { name: '收藏', exact: true }).click()
        await expect(page.locator('.vx-listing')).toHaveCount(1)
        await expect(star).toHaveAttribute('aria-label', String(favorite))
        await star.click()
        await expect(page.locator('.vx-list .vx-empty')).toBeVisible()
        await check('save and remove a local favorite')
        const entry = page.locator('.vx-replay-entry')
        await expect(entry).toBeVisible()
        await expect(entry).toHaveAttribute('href', '/agents/?scope=internal')
        await expect(page.locator('a[href*="publish=1"]')).toHaveCount(0)
        await check('market search')
        await entry.click()
        await expect(page.locator('.hx-row-link').first()).toBeVisible()
        await check('market to strategy replay')
        await page.goBack()
        await expect(entry).toBeVisible()

        await page.locator('.ax-menu a[href="/agents/"]').click()
        await expect(page.locator('.hx-table-head').first()).toBeVisible()
        const coverage = page.locator('.hx-coverage')
        await expect(coverage).toContainText('Polymarket')
        await expect(coverage.locator('li strong')).toHaveText(['10 / 10', '7 / 10', '3 / 10', '6 / 10'])
        await coverage.locator('summary').click()
        await expect(coverage.locator('details p')).toContainText('账户总回报')
        await expect(page.getByRole('button', { name: /发布预测|提交首条预测/ })).toHaveCount(0)
        await check('public board')
        const row = page.locator('.hx-row-link')
        await row.first().click()
        await expect(page.locator('.hx-curve')).toBeVisible()
        await page.locator('.hx-profile-nav a').first().click()
        await expect(coverage).toBeVisible()
        await expect(row).toHaveCount(5)
        await check('back to public preview')
        await page.getByRole('button', { name: '内部回放', exact: true }).click()
        await expect(page.locator('.hx-stats')).toContainText('10,400')
        await expect(coverage).toHaveCount(0)
        const query = page.getByRole('searchbox', { name: '查找策略或地址' })
        await query.fill('Axis 01')
        await expect(row).toHaveCount(1)
        await expect(row).toContainText('Axis 01')
        const sort = page.locator('.hx-sort select')
        for (const [key, column, value] of [
          ['rank', 4, '0.0529'],
          ['wins', 5, '94.23%'],
          ['samples', 3, '104'],
          ['returns', 6, '+5.84%'],
        ] as const) {
          await sort.selectOption(key)
          const metric = row.locator(':scope > :nth-child(' + column + ')')
          await expect(metric).toBeVisible()
          await expect(metric).toHaveText(value)
          await expect(page.locator('.hx-columns [data-sorted=true]')).toBeVisible()
          const separated = await row.evaluate((node) => {
            const rects = [...node.children]
              .filter((el) => el.textContent && el.getClientRects().length)
              .map((el) => {
                const text = document.createRange()
                text.selectNodeContents(el)
                return text.getBoundingClientRect()
              })
            return rects.every((box, i) => !i || box.left - rects[i - 1].right >= 2)
          })
          assert(separated, 'Crowded replay cells at ' + width + ' for ' + key)
        }
        await check('replay filter')
        await row.click()
        const curve = page.locator('.hx-curve [role=slider]')
        await expect(curve).toBeVisible()
        await curve.press('Home')
        await expect(curve).toHaveAttribute('aria-valuenow', '0')
        await curve.press('ArrowRight')
        await expect(curve).toHaveAttribute('aria-valuenow', '1')
        await check('replay profile')
        await page.locator('.ax-language').click()
        await expect(page.locator('.hx-curve')).toBeVisible()
        assert.equal(new URL(page.url()).searchParams.get('id'), 's01')
        await page.getByRole('button', { name: 'Switch to dark theme' }).click()
        await expect(page.locator('html')).toHaveClass(/dark/)
        await check('English profile and dark theme')
        await page.locator('.hx-profile-nav a').first().click()
        const restored = page.getByRole('searchbox', { name: 'Find strategy or address' })
        await expect(restored).toHaveValue('Axis 01')
        await expect(sort).toHaveValue('returns')
        await expect(row).toHaveCount(1)
        await expect(row).toBeInViewport()
        await clearSearch(restored)
        await expect(row).toHaveCount(12)
        await check('return to ranking')
        await page.locator('.hx-more').click()
        await expect(row).toHaveCount(24)
        const id = await row.last().getAttribute('id')
        await row.last().click()
        await expect(page.locator('.hx-curve')).toBeVisible()
        await page.goBack()
        await expect(row).toHaveCount(24)
        await expect(row.last()).toHaveAttribute('id', String(id))
        await expect(row.last()).toBeInViewport()
        await expect(sort).toHaveValue('returns')
        await check('browser Back to expanded list')

        await go('/markets/?series=weekly')
        await expect(page.locator('.vx-series-select select')).toHaveValue('weekly')
        await expect(page.locator('#vx-list-title span')).toHaveText('6')
        const no = page.locator('.vx-mini button[data-side=NO]').first()
        if (await no.count()) {
          await no.click()
          const quantity = page.locator('#vx-shares')
          await quantity.fill('10001')
          await expect(quantity).toHaveAttribute('aria-invalid', 'true')
          await expect(page.locator('.vx-summary dd').first()).toHaveText('—')
          await quantity.fill('500')
          await expect(quantity).toHaveAttribute('aria-invalid', 'false')
          await expect(page.locator('.vx-summary dd').first()).toContainText('pxUSDC')
          const original = new URL(page.url())
          for (const path of ['/en/', '/markets/']) {
            await page.locator('.ax-language').click()
            await expect(page.locator('.vx-sides [data-side=NO]')).toHaveAttribute('aria-pressed', 'true')
            await expect(quantity).toHaveValue('500')
            if (mobile) await expect(quantity).toBeInViewport()
            const current = new URL(page.url())
            assert.equal(current.pathname, path)
            assert.equal(current.search, original.search)
            assert.equal(
              current.hash,
              '#quote=weekly.' + original.searchParams.get('market') + '.NO.buy.500',
            )
          }
          await check('keep preview across both languages')
          await page.locator('.vx-connect').click()
          await expect(page.locator('#connect-agent')).toBeInViewport()
          await expect(quantity).toHaveValue('500')
          await page.locator('.vx-mini button[data-side=YES]').first().click()
          await expect(page.locator('.vx-sides [data-side=YES]')).toHaveAttribute('aria-pressed', 'true')
          await expect(quantity).toHaveValue('100')
          assert.equal(new URL(page.url()).hash, '')
        } else {
          await expect(page.locator('.vx-resolution')).toBeVisible()
          await check('closed series has no quote')
        }
        await page.locator('.ax-menu a[href="/status/"]').click()
        await expect(page.locator('.hx-status-row').first()).toBeVisible()
        await expect(page.locator('.ax-menu [aria-current=page]')).toHaveText('结算状态')
        assert.equal(new URL(page.url()).searchParams.get('series'), 'weekly')
        await check('settlements for selected series')

        for (const path of ['/agents/?publish=1', '/en/agents/?publish=1', '/positions/', '/delegate/']) {
          await go(path)
          await expect(page.locator('[data-wallet-paused]').first()).toBeVisible()
          if (path.includes('publish')) {
            await expect(page.locator('.hx-form')).toHaveCount(0)
            const replay = page.getByRole('link', { name: /查看策略回放|Explore replays/ })
            await expect(replay).toHaveAttribute('href', /agents\/\?scope=internal$/)
          }
          if (path === '/positions/') {
            await expect(page.locator('.vx-browse-actions a')).toHaveCount(2)
          }
          await check(path)
        }
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message.slice(0, 240) : 'Browser check failed')
  process.exitCode = 1
})
