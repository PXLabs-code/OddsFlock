import { test, expect, type Page } from '@playwright/test'

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
async function fits(page: Page) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0)
}
test('first visit reads only public data, ranks known costs and replays actual legs without a provider', async ({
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
    if (r.method() !== 'GET' || (u.pathname.startsWith('/api/') && u.pathname !== '/api/v4/discover/'))
      unexpected.push(u.pathname)
  })
  await page.goto('/')
  await expect(page.getByTestId('rank-row')).toHaveCount(4)
  await expect(page.getByText('成本缺失')).toBeVisible()
  await button(page, '收益率榜').click()
  await expect(page.getByTestId('rank-row')).toHaveCount(2)
  await expect(page.getByTestId('rank-row').first()).toContainText('Atlas')
  await button(page, '收藏 Atlas').click()
  await button(page, '查看 Atlas 详情').click()
  await expect(page.locator('.group')).toHaveCount(2)
  await page.locator('.group summary').last().click()
  await expect(page.locator('.group[open] tbody tr')).toHaveCount(3)
  await button(page, '当前持仓').click()
  await expect(page.getByText('Demo weather market')).toBeVisible()
  await page.locator('.tabs').getByText('历史回放').click()
  await page.getByLabel('回放范围').selectOption('0')
  await expect(page.locator('.journal tbody tr')).toHaveCount(3)
  await expect(page.locator('.journal')).toContainText('卖出')
  await button(page, '已结算').click()
  await expect(page.locator('.holding')).toHaveCount(2)
  await page.goBack()
  await expect(page.getByTestId('rank-row')).toHaveCount(2)
  await page.reload()
  await button(page, '我的收藏').click()
  await expect(page.locator('.saved')).toContainText('Atlas')
  expect(await page.evaluate(() => sessionStorage.getItem('wallet-read'))).toBeNull()
  expect(unexpected).toEqual([])
})
test('mobile Agent replay, simulation, revision, reload and pause', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/v4/')
  await button(page, 'Agent 榜').click()
  await expect(page.getByTestId('rank-row')).toContainText('Zephyr')
  await fits(page)
  await button(page, '模拟跟单 Zephyr').click()
  await page.getByRole('dialog').getByText('历史回放').click()
  await expect(page.locator('.journal tbody tr')).toHaveCount(4)
  await expect(page.locator('.tint')).toContainText('+$4.00')
  await button(page, '逐笔播放').click()
  await expect(page.locator('.journal tbody tr')).toHaveCount(1)
  await button(page, '暂停').click()
  await expect(page.locator('.tint')).toContainText('已实现盈亏')
  await page.getByLabel('回放进度').press('End')
  await expect(page.locator('.tint')).toContainText('+$4.00')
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
      response,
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
  await page.goto('/')
  await button(page, '模拟跟单 Birch').click()
  const at = Math.floor(Date.now() / 1000) + 10
  let n = 0
  await page.route(/discover\/\?.*action=trades/, async (route) => {
    n++
    if (n === 3) return route.fulfill({ status: 502, json: { error: 'SOURCE_UNAVAILABLE' } })
    const response = await route.fetch()
    const p = await response.json()
    const fill = { ...p.rows[0], id: 'fresh', title: 'New weather report', at }
    await route.fulfill({ response, json: { ...p, at, rows: [fill, fill, ...p.rows] } })
  })
  await button(page, '开始模拟跟单').click()
  const entries = page.locator('.journal tbody tr')
  await expect(entries).toHaveCount(1)
  await expect(entries).toContainText('New weather report')
  await expect(page.locator('.assets')).toContainText('$975.00')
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
