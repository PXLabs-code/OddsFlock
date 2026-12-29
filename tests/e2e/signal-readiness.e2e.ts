import { test, expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { orderFixture } from '../unit/reconciliation-orders'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const signals = /discover\/\?.*action=signals/
function orders(address: string, cutoff: number, age = 1) {
  const frame = orderFixture(address, cutoff, '1', age)
  return {
    status: 'VERIFIED',
    frame,
    digest: createHash('sha256').update(JSON.stringify(frame)).digest('hex'),
  }
}

test('mobile wallet setup checks one wallet on demand, saves without trading and recovers', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 675 })
  // Older mobile WebViews have AbortSignal.timeout but lack AbortSignal.any.
  await page.addInitScript(() => Object.defineProperty(AbortSignal, 'any', { value: undefined }))
  const begin = Math.floor(Date.now() / 1000)
  await page.clock.setFixedTime(new Date(begin * 1000))
  let cutoff = 0
  let reads = 0
  await page.route(signals, async (route) => {
    reads++
    const req = route.request()
    expect(req.headers().authorization).toBeUndefined()
    const address = new URL(req.url()).searchParams.get('address')!
    expect(address).toBe('0x' + '2'.repeat(40))
    await route.fulfill({ json: cutoff ? orders(address, cutoff) : { status: 'PENDING' } })
  })
  await page.goto('/')
  await expect(button(page, '模拟跟单 Birch')).toBeVisible()
  expect(reads).toBe(0)
  await button(page, '模拟跟单 Birch').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('暂无已核验订单数据')
  await expect(dialog).toContainText('等待期间不会跟单买卖')
  expect(reads).toBe(1)
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  await dialog.getByRole('button', { name: '保存模拟计划' }).click()
  const summary = page.locator('.summary')
  await expect(summary).toContainText('等待数据')
  await expect(summary).toContainText('尚无跟单买卖')
  await expect(summary).not.toContainText(/模拟中|同步至/)
  await expect(page.locator('.numbers.tint')).toContainText('现金余额$1,000.00')
  await expect(page.locator('.journal tbody tr')).toHaveCount(0)
  expect(reads).toBe(2)
  cutoff = begin + 5
  await page.clock.setFixedTime(new Date(cutoff * 1000))
  await button(page, '刷新跟单').click()
  await expect(summary).toContainText('已有模拟成交')
  await expect(page.locator('.journal tbody tr')).toHaveCount(1)
  await button(page, '暂停跟单').click()
  await expect(summary).toContainText('已暂停')
  cutoff += 10
  await page.clock.setFixedTime(new Date(cutoff * 1000))
  await button(page, '继续跟单').click()
  await expect(summary).toContainText('等待核验')
  await expect(summary).not.toContainText(/已有模拟成交|同步至/)
  await expect(page.locator('.journal tbody tr')).toHaveCount(1)
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0)
})

test('desktop preview distinguishes request errors, expires without polling and never copies history', async ({
  page,
}) => {
  const start = Math.floor(Date.now() / 1000)
  await page.clock.install({ time: new Date(start * 1000) })
  let reads = 0
  await page.route(signals, async (route) => {
    reads++
    if (reads === 1) return route.fulfill({ status: 502, json: { error: 'SOURCE_UNAVAILABLE' } })
    const address = new URL(route.request().url()).searchParams.get('address')!
    const now = await page.evaluate(() => Math.floor(Date.now() / 1000))
    await route.fulfill({ json: orders(address, now, reads === 2 ? 1 : 30) })
  })
  await page.goto('/')
  const preview = page.locator('.rail .order-readiness')
  await expect(preview).toContainText('尚未检查订单数据')
  expect(reads).toBe(0)
  await button(page, '检查订单').click()
  await expect(preview).toContainText('暂时无法获取订单数据')
  await button(page, '重新检查').click()
  await expect(preview).toContainText('订单数据已核验至')
  await page.clock.fastForward(121_000)
  await expect(preview).toContainText('订单数据已过期')
  expect(reads).toBe(2)
  await button(page, '保存模拟计划').click()
  await expect.poll(() => reads).toBe(3)
  await page.clock.fastForward(5_000)
  await button(page, '刷新跟单').click()
  const summary = page.locator('.summary')
  await expect(summary).toContainText('已同步')
  await expect(summary).toContainText('暂无本轮跟单成交')
  await expect(page.locator('.journal tbody tr')).toHaveCount(0)
  await expect(page.locator('.numbers.tint')).toContainText('现金余额$1,000.00')
  await button(page, '钱包榜').click()
  await expect(button(page, '管理模拟跟单')).toBeVisible()
  await expect(page.locator('.rail')).toContainText('仅跟随已核验订单')
  await expect(preview).toHaveCount(0)
})

test('editing a new wallet checks once and rejects data for another wallet', async ({ page }) => {
  const reads: string[] = []
  await page.route(signals, async (route) => {
    reads.push(new URL(route.request().url()).searchParams.get('address')!)
    const now = await page.evaluate(() => Math.floor(Date.now() / 1000))
    await route.fulfill({ json: orders('0x' + '1'.repeat(40), now) })
  })
  await page.goto('/')
  const capital = page.getByRole('spinbutton', { name: '模拟本金' })
  const preview = page.locator('.rail .order-readiness')
  await capital.fill('1100')
  await expect(preview).toContainText('订单数据未通过核验')
  await capital.fill('1200')
  await button(page, '模拟跟单 Atlas').click()
  await expect(preview).toContainText('订单数据已核验至')
  expect(reads).toEqual(['0x' + '2'.repeat(40), '0x' + '1'.repeat(40)])
})
