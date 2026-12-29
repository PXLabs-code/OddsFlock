import { test, expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { syntheticFrame } from '../unit/reconciliation-boards'
import { account, id } from '../unit/reconciliation-fixture'
import { buildOperations } from '../../src/features/reconciliation/operations'
import { periods } from '../../src/features/reconciliation/ranking'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
function envelope(frame: unknown) {
  return {
    status: 'VERIFIED',
    frame,
    digest: createHash('sha256').update(JSON.stringify(frame)).digest('hex'),
  }
}
test.describe('independent and reference views', () => {
  test.use({ timezoneId: 'America/New_York' })
  test('four cached periods, two metrics, independent operation index and clearly separated source views', async ({
    page,
  }) => {
    const cutoff = Math.floor(Date.now() / 1000) - 120
    const boards = periods.map((p) => envelope(syntheticFrame(p, cutoff, 3)))
    const x = account({ pUSD: 1000 })
    x.entry('BUY', { pUSD: -600, 1: 1000 })
    x.mark('1', '0.8')
    const r = x.report(),
      frame = buildOperations(r, id(1).slice(2), r.verifiedAt)
    frame.cutoff = cutoff
    frame.start = cutoff - 30 * 86400
    frame.generation = cutoff + 6
    frame.expires = cutoff + 3900
    frame.body.period = 'month'
    frame.body.rows[0].at = cutoff - 70
    const api: { [key: string]: number } = {}
    page.on('request', (r) => {
      const action = new URL(r.url()).searchParams.get('action')
      if (action) api[action] = (api[action] ?? 0) + 1
    })
    await page.route(/discover\/\?.*action=verification/, (route) => route.fulfill({ json: boards }))
    await page.route(/discover\/\?.*action=operations/, (route) =>
      route.fulfill({ json: envelope(frame) }),
    )
    await page.goto('/')
    const strip = page.locator('.verification-strip').first()
    await expect(strip).toContainText('可信榜 · 已独立验证')
    const rows = page.getByTestId('rank-row')
    await expect(rows).toHaveCount(3)
    await expect(rows.first()).toContainText('$200.00')
    await button(page, '切换主题').click()
    await expect(page.locator('html')).toHaveClass(/dark/)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 850 })
      for (const metric of ['收益额榜', '收益率榜']) {
        await button(page, metric).click()
        for (const period of ['24小时', '7天', '全部', '30天']) {
          await page.locator('.periods').getByRole('button', { name: period, exact: true }).click()
          await expect(strip).toContainText('已独立验证')
          await expect(rows.first()).toContainText('33.33%')
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          ).toBeLessThanOrEqual(0)
        }
      }
    }
    expect(api.verification).toBe(1)
    await expect(strip).toContainText('不能代表本金回报')
    await button(page, '查看 Fixture 1 详情').click()
    await page.locator('.profile details summary').click()
    await expect(page.locator('.profile')).toContainText('纯交易收益 $200.00')
    await expect(page.locator('.verified-operations')).toContainText('成交额 $600.000000')
    await page.getByLabel('链上成交排序').selectOption('loss')
    await expect(page.locator('.verified-operations')).toContainText('没有符合此排序条件的成交')
    expect(api.trades ?? 0).toBe(0)
    expect(api.operations).toBe(1)
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(0)
    await button(page, '查看公开成交估算').click()
    await expect(page.locator('.history')).toContainText('按公开成交先进先出估算')
    await expect(page.locator('.trades')).toBeVisible()
    await page.goBack()
    await button(page, '查看官方参考').click()
    await expect(strip).toContainText('官方参考 · 未经独立验证')
    await expect(page.getByTestId('rank-row').first()).toContainText('Atlas')
    await button(page, '返回可信榜').click()
    await expect(rows.first()).toContainText('Fixture 1')
  })
  test('bad digest, mixed scope and expired generations never claim verification', async ({ page }) => {
    const cutoff = Math.floor(Date.now() / 1000) - 60
    const good = syntheticFrame('month', cutoff, 1)
    const pending = { status: 'PENDING' }
    let third: unknown = { ...envelope(good), digest: '0'.repeat(64) }
    await page.route(/discover\/\?.*action=verification/, (route) =>
      route.fulfill({ json: [pending, pending, third, pending] }),
    )
    await page.goto('/')
    const strip = page.locator('.verification-strip').first()
    await expect(strip).toContainText('核算快照未通过校验')
    await expect(page.getByTestId('rank-row').first()).toContainText('Birch')
    third = envelope(syntheticFrame('week', cutoff, 1))
    await page.reload()
    await expect(strip).toContainText('核算快照未通过校验')
    third = { status: 'STALE', cutoff: cutoff - 5000 }
    await page.reload()
    await expect(strip).toContainText('独立核算已过期')
    await expect(strip).toContainText('官方参考 · 未经独立验证')
    third = envelope(good)
    await page.reload()
    await expect(strip).toContainText('可信榜 · 已独立验证')
    await expect(page.getByTestId('rank-row')).toHaveCount(1)
  })
})
