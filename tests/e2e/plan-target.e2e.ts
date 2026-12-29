import { createHash } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { top } from '../../src/features/reconciliation/ranking'
import { syntheticFrame } from '../unit/reconciliation-boards'
import { addr } from '../unit/reconciliation-fixture'

function board(cutoff: number, leader: number, size: number) {
  const frame = syntheticFrame('month', cutoff, size)
  const { body } = frame
  const row = body.results[leader - 1]
  row.liquidity = String(BigInt(row.liquidity) + 1_000_000n)
  row.economic = String(BigInt(row.economic) + 1_000_000n)
  body.amount = top(body.results, false)
  body.rate = top(body.results, true)
  return {
    status: 'VERIFIED',
    frame,
    digest: createHash('sha256').update(JSON.stringify(frame)).digest('hex'),
  }
}

async function setup(page: Page) {
  const cutoff = Math.floor(Date.now() / 1000) - 120
  const pending = { status: 'PENDING' }
  let current = board(cutoff, 2, 2)
  const reads: string[] = []
  await page.route(/discover\/\?.*action=verification/, (route) =>
    route.fulfill({ json: [pending, pending, current, pending] }),
  )
  await page.route(/discover\/\?.*action=signals/, (route) => {
    reads.push(new URL(route.request().url()).searchParams.get('address')!)
    return route.fulfill({ json: pending })
  })
  await page.goto('/')
  const rows = page.getByTestId('rank-row')
  await expect(rows.first()).toContainText('Fixture 2')
  async function refresh(size: number) {
    current = board(cutoff + 60, 1, size)
    // A background refresh must not depend on interacting with the board behind a dialog.
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(rows.first()).toContainText('Fixture 1')
    await expect(rows).toHaveCount(size)
  }
  return { reads, refresh }
}

test('checking the default wallet pins it across a reorder until another wallet is chosen', async ({
  page,
}) => {
  const { reads, refresh } = await setup(page)
  const rail = page.locator('.rail')
  await rail.getByRole('button', { name: '检查订单' }).click()
  await expect(rail).toContainText('暂无已核验订单数据')
  await refresh(2)
  await expect(rail.locator('.identity b')).toHaveText('Fixture 2')
  await expect(page.locator('.rank-row.selected')).toContainText('Fixture 2')
  await expect(rail).toContainText('暂无已核验订单数据')
  expect(reads).toEqual([addr(2)])

  await page.getByRole('button', { name: '模拟跟单 Fixture 1' }).click()
  await expect(rail.locator('.identity b')).toHaveText('Fixture 1')
  await expect(rail).toContainText('暂无已核验订单数据')
  expect(reads).toEqual([addr(2), addr(1)])
  await rail.getByRole('button', { name: '保存模拟计划' }).click()
  await expect(page.locator('.summary .identity b')).toHaveText('Fixture 1')
  await expect.poll(() => reads).toEqual([addr(2), addr(1), addr(1)])
})

test('mobile edits and the saved plan keep their target after the wallet drops off the board', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const { reads, refresh } = await setup(page)
  await page.getByRole('button', { name: '模拟跟单 Fixture 2' }).click()
  const dialog = page.getByRole('dialog')
  const capital = dialog.getByRole('spinbutton', { name: '模拟本金' })
  await capital.fill('1234')
  await expect(dialog).toContainText('暂无已核验订单数据')
  await refresh(1)
  await expect(page.locator('.rank-row.selected')).toHaveCount(0)
  await expect(dialog.locator('.identity b')).toHaveText('Fixture 2')
  await expect(capital).toHaveValue('1234')
  await dialog.getByRole('button', { name: '保存模拟计划' }).click()
  await expect(page.locator('.summary .identity b')).toHaveText('Fixture 2')
  await expect(page.locator('.assets')).toContainText('$1,234.00')
  await expect.poll(() => reads).toEqual([addr(2), addr(2)])
})
