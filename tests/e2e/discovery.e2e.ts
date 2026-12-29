import { test, expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { orderFixture } from '../unit/reconciliation-orders'

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
test('equal digit counts align amounts and fixed star columns', async ({ page }) => {
  await page.route(/discover\/\?.*action=board/, async (route) => {
    const response = await route.fetch()
    const { snapshot, stale, refreshing, ...board } = await response.json()
    expect(snapshot).toBeTruthy()
    board.profitRows[0].pnl = 4119329.1
    board.profitRows[1].pnl = 2748773.35
    board.profitRows[1].name = 'A much longer wallet name'
    const digest = createHash('sha256').update(JSON.stringify(board)).digest('hex')
    await route.fulfill({ json: { ...board, snapshot: digest, stale, refreshing } })
  })
  await page.goto('/')
  const rows = page.getByTestId('rank-row')
  await expect(rows.first()).toContainText('+$4,119,329.10')
  await expect(rows.nth(1)).toContainText('+$2,748,773.35')
  for (const width of [1600, 1024, 390, 360]) {
    await page.setViewportSize({ width, height: 850 })
    const boxes = await rows.evaluateAll((items) =>
      items.slice(0, 2).map((row) => {
        const rect = (sel: string) => row.querySelector(sel)!.getBoundingClientRect()
        const amount = rect(':scope > :nth-child(3) strong')
        return {
          left: amount.left,
          right: amount.right,
          gap: amount.left - rect('.person').right,
          star: rect('.person .icon').left,
          avatar: rect('.identity svg').left,
        }
      }),
    )
    for (const key of ['left', 'right', 'star', 'avatar'] as const)
      expect(Math.abs(boxes[0][key] - boxes[1][key])).toBeLessThan(1)
    expect(boxes[0].gap).toBeGreaterThanOrEqual(0)
    await fits(page)
  }
})
test.describe('local trade timestamps', () => {
  test.use({ timezoneId: 'Asia/Shanghai' })
  test('keeps the local date together across a year boundary', async ({ page }) => {
    await page.route(/discover\/\?.*action=trades/, async (route) => {
      const response = await route.fetch()
      const data = await response.json()
      if (!new URL(route.request().url()).searchParams.has('window'))
        data.rows[0].at = Date.parse('2026-12-31T16:02:03Z') / 1000
      // A rewritten body must not inherit the compressed body's length or encoding.
      await route.fulfill({ status: response.status(), json: data })
    })
    await page.goto('/')
    await button(page, '查看 Birch 详情').click()
    const stamp = page.locator('.trades time').first()
    await expect(stamp).toHaveText(/\d\d-\d\d-\d\d \d\d:\d\d:\d\d/)
    await expect(stamp.locator('span').first()).toHaveCSS('white-space', 'nowrap')
    await button(page, '历史操作').click()
    await expect(stamp).toHaveText('27-01-01 00:02:03')
  })
})
async function fits(page: Page) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0)
}
test('saved favorites survive the old dashboard link and first render with no wallet', async ({
  page,
  request,
}) => {
  const saved = {
    stars: [{ source: 'wallet', address: '0x' + '1'.repeat(40), name: 'Archived favorite' }],
    books: [],
    alerts: [],
  }
  await page.addInitScript((data) => {
    if (!localStorage.getItem('oddsflock.discovery.1'))
      localStorage.setItem('oddsflock.discovery.1', JSON.stringify(data))
  }, saved)
  await page.goto('/v4/')
  await expect(page).toHaveURL('http://127.0.0.1:3177/')
  await button(page, '我的收藏').click()
  await expect(page.getByText('Archived favorite', { exact: true }).first()).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('oddsflock.discovery.1')!))).toEqual(
    saved,
  )
  await button(page, '登录 / 注册').click()
  await expect(page.getByRole('dialog')).toContainText('本地离线预览')
  const path = '/api/v4/discover/?source=wallet&action=plans'
  const headers = { 'X-OddsFlock': 'discover' }
  expect((await request.get(path, { headers })).ok()).toBeTruthy()
  expect(
    (await request.get(path, { headers: { ...headers, Origin: 'https://other.invalid' } })).ok(),
  ).toBeFalsy()
})

test('first visit reads only public data, ranks known costs and shows public history without a provider', async ({
  page,
}) => {
  const unexpected: string[] = []
  await page.addInitScript(() => {
    const record = () => sessionStorage.setItem('wallet-read', 'yes')
    Object.defineProperty(window, 'ethereum', { get: record })
    window.addEventListener('eip6963:requestProvider', record)
  })
  page.on('request', (r) => {
    const u = new URL(r.url())
    if (
      u.searchParams.get('action') === 'stats' ||
      r.method() !== 'GET' ||
      (u.pathname.startsWith('/api/') && u.pathname !== '/api/v4/discover/')
    )
      unexpected.push(u.pathname)
  })
  await page.goto('/')
  await expect(page.getByTestId('rank-row')).toHaveCount(4)
  const coverage = page.locator('.summary-line')
  await expect(coverage).toContainText('入榜 4/4')
  await expect(coverage).toContainText('截至')
  await expect(coverage).toContainText('本地时间')
  await coverage.locator('summary').click()
  await expect(coverage).toContainText('买入金额缺失 1')
  await expect(coverage).toContainText('读取未完成 1')
  await expect(coverage).toContainText('同一时间窗的公开买入额')
  await coverage.locator('summary').click()
  await expect(page.locator('footer, .public-note, .setup .outline')).toHaveCount(0)
  await expect(page.locator('.rail')).toContainText('Birch')
  await page.getByTestId('rank-row').nth(1).locator('strong').first().click()
  await expect(page.locator('.rail')).toContainText('Atlas')
  await button(page, '操作详细 Atlas').click()
  const proof = page.locator('details').filter({ hasText: '核算明细' })
  await expect(proof.locator('summary')).toContainText('公开买入 1 笔')
  await expect(proof.locator('summary')).toContainText('$120.00')
  await proof.locator('summary').click()
  await expect(proof).toContainText('正向 1 页与反向 1 页')
  await expect(proof).toContainText('未计费用')
  await proof.locator('summary').click()
  await expect(button(page, '逐笔操作')).toHaveAttribute('aria-pressed', 'true')
  await button(page, '历史操作').click()
  await expect(page.locator('.operation')).toHaveCount(3)
  await expect(page.getByText(/跟单明细|模拟持仓|已跟单/)).toHaveCount(0)
  await page.goBack()
  await button(page, '收益率榜').click()
  await expect(page.getByTestId('rank-row')).toHaveCount(2)
  await expect(page.getByTestId('rank-row').first()).toContainText('Atlas')
  await button(page, '收藏 Atlas').click()
  await button(page, '查看 Atlas 详情').click()
  await expect(page.locator('.numbers')).toContainText('30天收益额')
  await expect(page.locator('.numbers')).toContainText('30天收益率')
  await expect(page.locator('.numbers')).toContainText('1 / 3 盈利')
  await page.getByLabel('排序方式').selectOption('group')
  await expect(page.locator('.group')).toHaveCount(2)
  await expect(page.locator('.market-link').first()).toHaveAttribute(
    'href',
    'https://polymarket.com/event/weather/coastal-wind',
  )
  await page.locator('.group summary > small').last().click()
  await expect(page.locator('.trade-result')).toHaveCount(3)
  await expect(page.locator('.trade-result').nth(1)).toContainText('+$16.00/+160%')
  await expect(page.locator('.group[open] tbody tr')).toHaveCount(3)
  await button(page, '当前持仓').click()
  await expect(page.getByText('Demo weather market')).toBeVisible()
  await button(page, '历史操作').click()
  await expect(page.locator('.operation')).toHaveCount(3)
  await expect(page.locator('.history')).toContainText('卖出')
  await expect(page.locator('.history th')).toHaveText([
    '时间 (本地)',
    '预测事件',
    '操作 · 方向',
    '成交价',
    '份额',
    '成交额',
    '凭证',
  ])
  await page.goBack()
  await expect(page.getByTestId('rank-row')).toHaveCount(2)
  await page.reload()
  await button(page, '我的收藏').click()
  await expect(page.locator('.saved')).toContainText('Atlas')
  expect(await page.evaluate(() => sessionStorage.getItem('wallet-read'))).toBeNull()
  expect(unexpected).toEqual([])
})
test('mobile trade details show open returns, partial sales and separate settled holdings', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route(/discover\/\?.*action=trades/, async (route) => {
    const response = await route.fetch()
    const p = await response.json()
    for (const fill of p.rows) {
      if (fill.token === '1') {
        fill.payout = null
        fill.mark = 200000
      }
    }
    await route.fulfill({ status: response.status(), json: p })
  })
  await page.goto('/')
  await button(page, '查看 Birch 详情').click()
  await expect(page.locator('.trade-result').first()).toContainText('−$20.30')
  const sort = page.getByLabel('排序方式')
  const status = page.getByLabel('结算状态')
  await expect(sort).toHaveValue('time')
  await status.selectOption('pending')
  await expect(page.locator('.trade-result')).toHaveCount(2)
  await expect(page.locator('.trade-result').last()).toHaveText('+$13.00/+52%')
  await status.selectOption('settled')
  await expect(page.locator('.trade-result')).toHaveCount(1)
  await expect(page.locator('.trade-result')).toHaveText('−$20.30/−100%')
  await status.selectOption('all')
  await sort.selectOption('roi')
  await expect(page.locator('.trade-result').first()).toHaveText('+$16.00/+160%')
  await button(page, '降序').click()
  await expect(page.locator('.trade-result').first()).toHaveText('−$20.30/−100%')
  await sort.selectOption('pnl')
  await expect(page.locator('.trade-result').first()).toHaveText('+$16.00/+160%')
  await fits(page)
  await button(page, '当前持仓').click()
  await expect(page.locator('.positions').first().locator('th')).toHaveText([
    '预测事件',
    '方向',
    '份额',
    '市值',
    '盈亏',
  ])
  await status.selectOption('settled')
  await expect(page.locator('.positions tbody tr')).toHaveCount(1)
  await status.selectOption('all')
  await expect(page.locator('.position-heading')).toHaveText(['未平仓 · 1', '已结算 · 仍持有份额 · 1'])
  await button(page, '历史操作').click()
  await expect(page.locator('.operation')).toHaveCount(3)
  await page.getByLabel('筛选预测事件').fill('nothing-matches-123')
  await expect(page.locator('.operation')).toHaveCount(0)
  await page.getByLabel('筛选预测事件').fill('')
  await status.selectOption('settled')
  await expect(page.locator('.operation')).toHaveCount(1)
  await button(page, '我的跟单').first().click()
  await expect(page.getByText('还没有模拟跟单')).toBeVisible()
})
test('mobile Agent history, simulation, revision, reload and pause', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/v4/')
  await button(page, 'Agent 榜').click()
  await expect(page.getByTestId('rank-row')).toContainText('Zephyr')
  await fits(page)
  await button(page, '操作详细 Zephyr').click()
  await expect(button(page, '逐笔操作')).toHaveAttribute('aria-pressed', 'true')
  await button(page, '持仓推算').click()
  await expect(page.locator('.positions th')).toHaveText(['预测事件', '方向', '份额', '最近交易 (本地)'])
  await page.getByLabel('排序方式').selectOption('at')
  await page.getByLabel('筛选预测事件').fill('no-such-prediction-123')
  await expect(page.locator('.positions tbody tr')).toHaveCount(0)
  await button(page, '历史操作').click()
  await expect(page.locator('.operation')).toHaveCount(4)
  await expect(page.locator('.journal, .ledger-tabs')).toHaveCount(0)
  await button(page, '逐笔播放').click()
  await expect(page.locator('.operation')).toHaveCount(1)
  await button(page, '暂停').click()
  await page.getByLabel('历史操作进度').press('End')
  await expect(page.locator('.operation')).toHaveCount(4)
  await fits(page)
  await button(page, '模拟跟单').click()
  await page.getByRole('dialog').getByText('开始模拟跟单').click()
  await expect(page.getByText(/等待下一笔新交易/)).toBeVisible()
  await button(page, '调整参数').click()
  await page.getByRole('dialog').getByRole('spinbutton').first().fill('30')
  await button(page, '保存调整').click()
  await expect(page.locator('.summary')).toContainText('30%')
  await button(page, '暂停跟单').click()
  await page.reload()
  await button(page, '我的跟单').click()
  await expect(page.locator('.summary')).toContainText('已暂停')
  await button(page, '继续跟单').click()
  await page.setViewportSize({ width: 320, height: 675 })
  await fits(page)
  await button(page, '暂停跟单').click()
  await button(page, '删除模拟').click()
  await button(page, '确认删除').click()
  await expect(page.getByText('还没有模拟跟单')).toBeVisible()
})
test('alerts require a server pass, carry only fresh operations and forget the credential on reload', async ({
  page,
  request,
}) => {
  const endpoint = '/api/v4/discover/?source=wallet&action=alerts&address=0x' + '2'.repeat(40)
  const headers = { 'x-oddsflock': 'discover' }
  expect((await request.get(endpoint, { headers })).status()).toBe(403)
  expect((await request.post(endpoint, { headers })).status()).toBe(405)
  await page.goto('/v4/')
  await button(page, '查看 Birch 详情').click()
  await button(page, '操作提醒').click()
  const field = page.getByPlaceholder('仅输入 OddsFlock 订阅码')
  await field.fill('i'.repeat(40))
  await button(page, '验证订阅').click()
  await expect(page.getByText(/凭证无效/)).toBeVisible()
  const pass = 't'.repeat(40)
  await field.fill(pass)
  await button(page, '验证订阅').click()
  await page.route(/discover\/\?.*action=alerts/, async (route) => {
    const response = await route.fetch()
    const p = await response.json()
    const at = Math.floor(Date.now() / 1000) + 2
    await route.fulfill({
      status: response.status(),
      json: { ...p, at, rows: [{ ...p.rows[0], id: 'new', title: 'New trade', at }, ...p.rows] },
    })
  })
  await button(page, '开启该钱包提醒').click()
  await expect(page.locator('.receipt')).toHaveCount(1)
  await expect(page.locator('.receipt')).toContainText('New trade')
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(pass)
  await page.reload()
  await button(page, '订阅与提醒').click()
  await expect(field).toBeVisible()
})
test('wallet paper account ignores backfill, deduplicates refreshes and retains records offline', async ({
  page,
}) => {
  await page.clock.setFixedTime(new Date())
  await page.goto('/')
  await button(page, '模拟跟单 Birch').click()
  await expect(page.locator('.rail .order-readiness')).toContainText('暂无已核验订单数据')
  const at = Math.floor(Date.now() / 1000) + 10
  let n = 0
  await page.route(/discover\/\?.*action=signals/, async (route) => {
    n++
    if (n === 3) return route.fulfill({ status: 502, json: { error: 'SOURCE_UNAVAILABLE' } })
    if (n === 1) await page.clock.setFixedTime(new Date(at * 1000))
    const frame = orderFixture(new URL(route.request().url()).searchParams.get('address')!, at)
    const digest = createHash('sha256').update(JSON.stringify(frame)).digest('hex')
    await route.fulfill({ json: { status: 'VERIFIED', frame, digest } })
  })
  await button(page, '保存模拟计划').click()
  const entries = page.locator('.journal tbody tr')
  await expect(entries).toHaveCount(1)
  await expect(entries).toContainText('New weather report')
  await expect(entries).toContainText('10¢')
  await expect(entries).toContainText('50¢')
  await expect(page.locator('.numbers.tint')).toContainText('现金余额$975.00')
  // $25 bought 50 shares at the simulated ask. The bid marks them at $20.
  await expect(page.locator('.assets')).toContainText('$995.00')
  await button(page, '刷新跟单').click()
  await expect.poll(() => n).toBe(2)
  await expect(entries).toHaveCount(1)
  await button(page, '刷新跟单').click()
  await expect(page.getByText(/本次同步失败/)).toBeVisible()
  await expect(entries).toHaveCount(1)
  await page.reload()
  await button(page, '我的跟单').click()
  await expect(entries).toHaveCount(1)
})

test('retries transient board errors and keeps only the same period on throttling', async ({ page }) => {
  let attempts = 0
  let limited = false
  await page.route(/discover\/\?.*action=board/, async (route) => {
    if (limited) return route.fulfill({ status: 429, headers: { 'Retry-After': '60' } })
    if (++attempts === 1) return route.fulfill({ status: 502 })
    const response = await route.fetch()
    // Delta intentionally fails in the general fixture. For this cache test
    // model a complete two-candidate sample using only the verified rows.
    const { rows, at, cutoff, formula, source, window } = await response.json()
    const board = {
      rows,
      at,
      cutoff,
      formula,
      source,
      window,
      sample: rows.length,
      total: rows.length,
      excluded: {},
    }
    const snapshot = createHash('sha256').update(JSON.stringify(board)).digest('hex')
    await route.fulfill({
      json: { ...board, snapshot, stale: false, refreshing: false },
      headers: { 'x-cache-status': 'fresh' },
    })
  })
  await page.goto('/')
  const rows = page.getByTestId('rank-row')
  await expect(rows).toHaveCount(2)
  expect(attempts).toBeGreaterThanOrEqual(2)
  limited = true
  await button(page, '刷新榜单').click()
  await expect(page.getByRole('alert').filter({ hasText: '重新加载' })).toContainText('上次成功')
  await expect(rows).toHaveCount(2)
  await button(page, '24小时').click()
  await expect(page.getByRole('alert').filter({ hasText: '重新加载' })).toContainText(
    '公开数据暂时无法读取',
  )
  await expect(rows).toHaveCount(0)
  limited = false
  // Returning to the month can immediately render its cached rows. Wait for
  // the actual recovery response before tearing down the intercepted request.
  const recovered = page.waitForResponse((res) => {
    const u = new URL(res.url())
    return (
      u.pathname === '/api/v4/discover/' &&
      u.searchParams.get('action') === 'board' &&
      u.searchParams.get('source') === 'wallet' &&
      u.searchParams.get('window') === 'month' &&
      res.status() === 200
    )
  })
  await button(page, '30天').click()
  await recovered
  await expect(rows).toHaveCount(2)
  await expect(page.getByRole('alert').filter({ hasText: '重新加载' })).toHaveCount(0)
})

test('detail button opens activity and older trades have a full size button', async ({ page }) => {
  let olderReads = 0
  let firstReads = 0
  await page.route(/discover\/\?.*action=trades/, async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    const q = new URL(route.request().url()).searchParams
    if (q.has('prior')) return route.fulfill({ status: response.status(), json: data })
    expect(q.get('window')).toBe('month')
    const older = q.has('cursor')
    if (!older) firstReads++
    if (older && ++olderReads === 1) return route.fulfill({ status: 502 })
    await route.fulfill({
      status: response.status(),
      json: {
        ...data,
        rows: older ? data.rows.slice(1) : data.rows.slice(0, 1),
        next: older ? null : 'previous',
      },
    })
  })
  await page.goto('/')
  await button(page, '操作详细 Birch').click()
  const more = button(page, '加载全周期成交')
  await expect(more).toBeVisible()
  await expect(more).toHaveCSS('text-decoration-line', 'none')
  expect((await more.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  await page.getByLabel('排序方式').selectOption('pnl')
  await expect(more).toHaveCount(0)
  await expect(page.locator('.trade-result')).toHaveCount(3)
  // 40 shares sold for $16 gain plus 60 settled for $45 gain on the original lot.
  await expect(page.locator('.trade-result').first()).toContainText('+$61.00')
  expect(olderReads).toBe(2)
  const before = firstReads
  await expect(page.locator('.trade-result').nth(1)).toContainText('+$16.00')
  await button(page, '降序').click()
  await expect(page.locator('.trade-result').first()).toContainText('−$20.30')
  await page.goBack()
  await button(page, '操作详细 Birch').click()
  await expect(page.locator('.trade-result')).toHaveCount(3)
  expect(firstReads).toBe(before)
})

test('first visit renders the validated month while other periods and live reads are pending', async ({
  page,
}) => {
  const at = Math.floor(Date.now() / 1000)
  const entry = (window: string, name: string) => {
    const body = {
      source: 'wallet',
      window,
      at,
      cutoff: at - (at % 3600),
      formula: 'buys-v1',
      rows: [],
      profitRows: [
        {
          source: 'wallet',
          address: '0x' + '4'.repeat(40),
          name,
          rank: 1,
          pnl: 16,
          roi: null,
          cost: null,
          accuracy: null,
          count: null,
          trend: [],
        },
      ],
      sample: 1,
      total: 1,
      excluded: { 期内无买入: 1 },
    }
    return {
      ...body,
      snapshot: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
      stale: false,
    }
  }
  const bad = entry('week', 'Invalid sibling')
  bad.snapshot = '0'.repeat(64)
  let preloads = 0
  await page.addInitScript(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    crypto.subtle.digest = async (algorithm, data) => {
      if (new TextDecoder().decode(data).includes('Delayed sibling')) {
        document.documentElement.dataset.held = 'true'
        await new Promise<void>((resolve) =>
          window.addEventListener('release-digest', () => resolve(), { once: true }),
        )
      }
      return digest(algorithm, data)
    }
  })
  await page.route(/discover\/\?.*action=board/, (route) =>
    route.fulfill({ status: 202, headers: { 'Retry-After': '20' } }),
  )
  await page.route(/discover\/\?.*action=preload/, (route) => {
    preloads++
    return route.fulfill({
      json: [entry('day', 'Delayed sibling'), bad, entry('month', 'Available month')],
    })
  })
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('data-held', 'true')
  const ranks = page.getByTestId('rank-row')
  await expect(ranks.first()).toContainText('Available month')
  await button(page, '7天').click()
  await expect(ranks).toHaveCount(0)
  await button(page, '24小时').click()
  await expect(ranks).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('release-digest')))
  await expect(ranks.first()).toContainText('Delayed sibling')
  await button(page, '30天').click()
  await expect(ranks.first()).toContainText('Available month')
  expect(preloads).toBe(1)
})
