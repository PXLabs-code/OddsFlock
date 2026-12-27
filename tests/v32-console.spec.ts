// No RPC, exchange or real wallet. Prefer the published receipts. Before a
// release, use the validator's in-memory test-only fixture on loopback.
import { expect, test, type Page } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { loopback } from './wallet-fixture'
import { createLabFixture } from './v32-run/fixture'
import {
  auditPath,
  evidencePath,
  labPath,
  targetPrice,
  type FastReport,
  type LabReport,
} from '../src/v32/model'

const fastFile = 'docs/evidence/v32-fast.json'
const localFile = 'docs/evidence/v32-local.json'
const archive = async (): Promise<LabReport> => ({
  format: 'predictx-lab/1',
  local: JSON.parse(readFileSync(localFile, 'utf8')),
  fast: existsSync(fastFile)
    ? JSON.parse(readFileSync(fastFile, 'utf8'))
    : (await createLabFixture()).data,
})

test.use({ trace: 'off', serviceWorkers: 'block', reducedMotion: 'reduce', timezoneId: 'Asia/Shanghai' })
test.beforeEach(({ baseURL }) => {
  test.skip(!baseURL || !loopback(baseURL), 'Console fixtures are only for loopback servers')
})
async function stub(page: Page, baseURL: string, data: LabReport) {
  const origin = new URL(baseURL).origin
  const issues: string[] = []
  const state = {
    reply: data as unknown,
    release: data as unknown,
    status: 200,
    reads: 0,
    checks: 0,
    audit: 503,
    live: {} as unknown,
    issues,
  }
  page.on('pageerror', (err) => issues.push(err.name))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.documentElement.setAttribute('data-copy', text)
        },
      },
    })
  })
  await page.context().route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const refuse = () => {
      issues.push(request.method() + ' ' + url.pathname)
      return route.abort()
    }
    if (url.origin !== origin) return refuse()
    if (
      url.pathname === '/api/wallet/' &&
      request.method() === 'POST' &&
      request.postDataJSON()?.action === 'session'
    )
      return route.fulfill({ json: { session: null } })
    if (request.method() !== 'GET') return refuse()
    if (url.pathname === evidencePath) {
      const headers = await request.allHeaders()
      if (headers.authorization || headers.cookie || url.search) return refuse()
      return route.fulfill({ json: state.release })
    }
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const headers = await request.allHeaders()
    if (headers.authorization || headers.cookie || url.search) return refuse()
    if (url.pathname !== labPath && url.pathname !== auditPath) return refuse()
    const audit = url.pathname === auditPath
    if (audit) state.checks++
    else state.reads++
    const status = audit ? state.audit : state.status
    if (status !== 200)
      return route.fulfill({
        status,
        headers: { 'Retry-After': '10' },
        json: { error: { code: 'UNAVAILABLE' } },
      })
    return route.fulfill({ json: audit ? state.live : state.reply })
  })
  return state
}
async function fits(page: Page) {
  await page.evaluate(() => document.fonts.ready)
  const overflow = await page.locator('main').evaluate((root) => {
    const viewport = document.documentElement
    const list = viewport.scrollWidth > viewport.clientWidth ? ['viewport'] : []
    for (const el of root.querySelectorAll<HTMLElement>(
      ':is(.vx-card,summary,.lab-id,.lab-title,.lab-kpis>div,.lab-actions,.lab-switch)',
    )) {
      if (el.offsetWidth && el.scrollWidth > el.clientWidth + 1) list.push(el.className)
    }
    return list
  })
  expect(overflow).toEqual([])
}
test('bad data fails closed, respects Retry-After, and permits a genuine empty response', async ({
  page,
  baseURL,
}) => {
  const state = await stub(page, baseURL!, { format: 'predictx-lab/1', local: null, fast: null })
  await page.context().addCookies([{ name: 'px_console_test', value: 'loopback-only', url: baseURL! }])
  await page.clock.install()
  state.status = 429
  await page.goto('./testing/')
  await expect(page.locator('.lab-error')).toContainText('无法核验')
  const button = page.locator('.lab-actions .ax-secondary')
  await expect(button).toBeDisabled()
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  expect(state.reads).toBe(1)
  await page.clock.fastForward(11_000)
  await expect(button).toBeEnabled()
  state.status = 200
  state.reply = { format: 'predictx-lab/1', fast: { status: 'passed', chainId: 1 }, local: null }
  await button.click()
  await expect.poll(() => state.reads).toBe(2)
  await expect(button).toBeEnabled()
  await expect(page.locator('.lab-error')).toBeVisible()
  await expect(page.getByRole('progressbar')).toHaveCount(0)
  state.reply = { format: 'predictx-lab/1', local: null, fast: null }
  await button.click()
  await expect(page.getByText('暂无测试网记录')).toBeVisible()
  await expect(page.getByText('暂无独立本地压力测试记录')).toBeVisible()
  await expect(page.getByRole('button', { name: '下载报告' })).toBeDisabled()
  await expect(page.locator(`.ax-foot a[href="${evidencePath}"]`)).toHaveCount(1)
  await fits(page)
  expect(state.checks).toBe(0)
  expect(state.issues).toEqual([])
})

test.describe('Fast test records', () => {
  test('settled table uses every threshold and reveals named receipts, source prices and copyable hashes', async ({
    page,
    baseURL,
  }) => {
    const data = await archive(),
      fast = data.fast!
    const state = await stub(page, baseURL!, data)
    await page.goto('./en/testing/')
    await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30')
    await expect(page.locator('.lab-flag')).toHaveText('Passed')
    await expect(page.locator('.lab-stack')).toContainText('10,000')
    await expect(page.locator('.lab-kpis>div').last()).toContainText('Buy 3')
    await expect(page.locator('.lab-kpis>div').last()).toContainText('Sell 3')
    await fits(page)
    await page.getByRole('button', { name: /Round 1/ }).click()
    await page.getByRole('button', { name: 'ETH', exact: true }).click()
    const row = fast.rounds[0]
    const epoch = page.locator('.lab-times dd time').first()
    const cutoff = new Date(row.closesAt * 1000).toISOString().slice(11, 19)
    await expect(epoch).toContainText(cutoff)
    await page.getByRole('button', { name: 'Local', exact: true }).click()
    await expect(epoch).toContainText(
      new Date((row.closesAt + 8 * 3600) * 1000).toISOString().slice(11, 19),
    )
    await expect(page.locator('tbody tr')).toHaveCount(5)
    for (let i = 0; i < 5; i++) {
      const tr = page.locator('tbody tr').nth(i)
      const threshold = targetPrice(row.ethAnchorE8!, i + 5)
      const hit = BigInt(row.proof![1].priceE8) >= BigInt(threshold)
      const agent = !!(row.agentYesMask & (1 << (i + 5)))
      await expect(tr.locator('td')).toHaveText([
        agent ? 'YES' : 'NO',
        hit ? 'YES' : 'NO',
        agent === hit ? '1.00' : '0.00',
      ])
    }
    await page.locator('.lab-proof summary').press('Enter')
    await expect(page.locator('.lab-proof code')).toHaveText(row.proof![1].digest)
    await page.locator('.lab-expansion summary').first().click()
    await expect(page.locator('.lab-expansion').first()).toContainText(fast.market)
    await page.locator('.lab-expansion summary').last().click()
    await expect(page.locator('.lab-expansion').last()).toContainText(data.local!.summarySha256)
    await page.getByRole('link', { name: 'View receipts' }).click()
    await expect(page).toHaveURL(/#receipts$/)
    await page.getByRole('button', { name: 'Settlement & rolls' }).click()
    await page.getByRole('button', { name: /Show more/ }).click()
    await expect(page.locator('.lab-receipt')).toHaveCount(8)
    const tx = fast.receipts.filter((t) => t.kind === 'settle').at(-1)!
    const receipt = page.locator('.lab-receipt').filter({ hasText: tx.hash })
    await receipt.locator('summary').press('Enter')
    await expect(receipt.locator('code').nth(1)).toHaveText(tx.hash)
    await receipt.getByRole('button', { name: 'Copy Transaction hash' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-copy', tx.hash)
    await fits(page)
    await page.locator('.ax-language').click()
    await expect(page).toHaveURL(/\/testing\/$/)
    await expect(page.locator('h1')).toContainText('测试控制台')
    await page.getByRole('button', { name: '切换深色模式' }).click()
    await expect(page.locator('html')).toHaveClass(/dark/)
    await fits(page)
    const link = page.getByRole('button', { name: '下载报告' })
    await expect(link).toBeEnabled()
    state.release = { ...data, local: null }
    await link.click()
    await expect(page.locator('.lab-error')).toContainText('无法核对归档')
    state.release = data
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10_000 }),
      link.click(),
    ])
    await expect(page.locator('.lab-error')).toHaveCount(0)
    expect(download.suggestedFilename()).toBe('predictx-v32.json')
    expect(await download.failure()).toBeNull()
    expect(JSON.parse(readFileSync(await download.path(), 'utf8'))).toEqual(data)
    expect(state.checks).toBe(0)
    expect(state.issues).toEqual([])
  })
  test('manual verification is never polled and does not reuse success across failures', async ({
    page,
    baseURL,
  }) => {
    const data = await archive(),
      fast = data.fast!
    const state = await stub(page, baseURL!, data)
    await page.clock.install()
    await page.goto('./en/testing/')
    const button = page.getByRole('button', { name: /Verify latest block/ })
    await expect(button).toBeEnabled()
    await page.clock.fastForward(26_000)
    expect(state.reads).toBe(1)
    expect(state.checks).toBe(0)
    await button.click()
    await expect(page.locator('.lab-audit [role=alert]')).toBeVisible()
    await expect(button).toBeDisabled()
    await page.locator('.lab-actions .ax-secondary').click()
    await expect(page.locator('.lab-actions .ax-secondary')).toBeEnabled()
    await expect(button).toBeDisabled()
    await page.clock.fastForward(11_000)
    await expect(button).toBeEnabled()
    const good = {
      format: 'predictx-fast-check/1',
      market: fast.market,
      block: fast.ledger!.block,
      time: fast.ledger!.time,
      verified: true,
      settled: 30,
      deltaMicro: '0',
    }
    state.audit = 200
    state.live = good
    await button.click()
    await expect(page.locator('.lab-live')).toContainText(good.block)
    state.live = { ...good, market: fast.oracle }
    await button.click()
    await expect(page.locator('.lab-audit [role=alert]')).toBeVisible()
    await expect(page.locator('.lab-live')).toHaveCount(0)
    await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30')
    await fits(page)
    expect(state.checks).toBe(3)
    expect(state.issues).toEqual([])
  })
  test('a local clock cannot turn pending markets into results before a new report arrives', async ({
    page,
    baseURL,
  }) => {
    const data = await archive(),
      prefix = structuredClone(data.fast!)
    showFirstTrade(prefix)
    const state = await stub(page, baseURL!, { ...data, fast: prefix })
    await page.clock.install({ time: (prefix.firstClose - 10) * 1000 })
    await page.goto('./en/testing/')
    const progress = page.getByRole('progressbar')
    await expect(progress).toHaveAttribute('aria-valuenow', '0')
    await expect(page.locator('.lab-next')).toContainText('Next round cutoff')
    await expect(page.locator('.lab-next time')).toHaveAttribute(
      'datetime',
      new Date(prefix.rounds[1].closesAt * 1000).toISOString(),
    )
    await page.clock.fastForward(110_000)
    await expect(page.locator('.lab-next')).toContainText('Awaiting settlement')
    await expect(progress).toHaveAttribute('aria-valuenow', '0')
    await expect(page.locator('.lab-median b')).toHaveText('—')
    await expect(page.locator('.lab-audit')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Download report' })).toBeDisabled()
    await expect.poll(() => state.reads).toBeGreaterThan(1)
    await fits(page)
    state.reply = data
    await page.clock.fastForward(6000)
    await expect(progress).toHaveAttribute('aria-valuenow', '30')
    await expect(page.locator('.lab-next')).toHaveCount(0)
    state.status = 503
    await page.locator('.lab-actions .ax-secondary').click()
    await expect(page.locator('.lab-error')).toContainText('last successful read')
    await expect(page.getByRole('button', { name: 'Download report' })).toBeDisabled()
    await expect(progress).toHaveAttribute('aria-valuenow', '30')
    expect(state.checks).toBe(0)
    expect(state.issues).toEqual([])
  })
})
function showFirstTrade(report: FastReport) {
  report.status = 'running'
  report.receipts = report.receipts.slice(0, 6)
  report.updatedAt = report.receipts[5].time
  report.ledger = null
  report.checks.blockedUnauthorized = 2
  for (const r of report.rounds) {
    r.settledAt = r.claimedAt = r.resultYesMask = r.payoutMicro = r.proof = null
    if (r.round !== 1) r.openedAt = r.btcAnchorE8 = r.ethAnchorE8 = null
  }
}
