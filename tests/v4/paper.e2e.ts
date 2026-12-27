import { test, expect, type Page } from '@playwright/test'
import { wallet } from './public-data.mjs'
import type { PaperArchive } from '../../src/v5/paper/books'

function guard(page: Page) {
  const problems: string[] = []
  const paths: string[] = []
  page.on('pageerror', (err) => problems.push(err.message))
  page.on('request', (req) => {
    const url = new URL(req.url())
    if (url.hostname !== '127.0.0.1') problems.push('external request')
    if (url.pathname.startsWith('/api/')) {
      paths.push(url.search)
      if (url.pathname !== '/api/v4/') problems.push(url.pathname)
      if (req.method() === 'POST' && !req.postDataJSON().command.kind.startsWith('paper.'))
        problems.push('unexpected command')
    }
  })
  return { problems, paths }
}
async function fits(page: Page) {
  await expect(page.getByTestId('viewer')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(
    true,
  )
}

test('from a public address replay delayed prints and inspect virtual charges, limits, missing trades and export', async ({
  page,
}) => {
  const { problems } = guard(page)
  await page.goto('/v4/?agent=poly-' + wallet(2))
  await page.getByTestId('try-paper').click()
  const modal = page.getByRole('dialog')
  await expect(modal).toBeVisible()
  await expect(page.getByTestId('paper-source')).toHaveValue(wallet(2))
  const submit = page.getByTestId('confirm-paper')
  await expect(submit).toBeDisabled()
  await page.getByTestId('paper-risk').check()
  await page.getByTestId('paper-capital').fill('0.1')
  await expect(submit).toBeDisabled()
  await page.getByTestId('paper-capital').fill('250.50')
  await expect(submit).toBeEnabled()
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST'),
    submit.click(),
  ])
  expect(response.status()).toBe(200)
  const result = (await response.json()).paper
  expect(result.selected.rules.capitalMicro).toBe(250_500000)
  expect(result.selected.mode).toBe('replay')
  expect(result.selected.ledger.signals).toBe(3)
  expect(result.selected.ledger.partial).toBe(1)
  expect(result.selected.ledger.fills).toBe(2)
  await expect(modal).toHaveCount(0)
  await expect(page.getByTestId('paper-summary')).toContainText('66.67%')
  await expect(page.getByTestId('paper-positions')).toContainText('Coastal wind')
  const entries = page.getByTestId('paper-entry')
  await expect(entries).toHaveCount(3)
  await entries.first().locator('summary').click()
  await expect(entries.first()).toContainText('等待期内未见可用成交')
  await entries.last().locator('summary').click()
  await expect(entries.last()).toContainText('参考成交量不足')
  await expect(entries.last()).toContainText('(+70s)')
  await page.getByRole('button', { name: '跳过', exact: true }).click()
  await expect(entries).toHaveCount(1)
  await page.getByRole('button', { name: '本页全部' }).click()
  await page.reload()
  await expect(entries).toHaveCount(3)
  await page.evaluate(() => {
    URL.createObjectURL = (blob) => {
      ;(window as typeof window & { record: Blob }).record = blob as Blob
      return 'blob:paper-export'
    }
    HTMLAnchorElement.prototype.click = function () {}
  })
  await page.getByTestId('paper-export').click()
  await page.waitForFunction(() => !!(window as typeof window & { record: Blob }).record)
  const raw = await page.evaluate(() => (window as typeof window & { record: Blob }).record.text())
  const archive = JSON.parse(raw) as PaperArchive
  expect(archive.simulated).toBe(true)
  expect(archive.journal).toHaveLength(3)
  expect(archive.book.id).toBe(result.selected.id)
  expect(raw).not.toMatch(/viewer|demo-|myIntent|never-save|transaction_hash|proxy_wallet/)
  let calls = 0
  page.on('request', () => {
    calls++
  })
  await page.getByTestId('review-paper').click()
  const file = page.getByTestId('paper-file')
  await file.setInputFiles({
    name: 'report.json',
    mimeType: 'application/json',
    buffer: Buffer.from(raw),
  })
  await expect(page.getByTestId('review-result')).toContainText('账目计算一致')
  archive.journal[0].grossMicro++
  await file.setInputFiles({
    name: 'report.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(archive)),
  })
  await expect(page.getByTestId('review-result')).toContainText('流水 #1')
  await page.keyboard.press('Escape')
  expect(calls).toBe(0)
  await page.getByTestId('paper-again').click()
  await expect(page.getByTestId('paper-capital')).toHaveValue('250.5')
  await expect(page.getByTestId('paper-risk')).not.toBeChecked()
  await page.keyboard.press('Escape')
  await page.getByTestId('end-paper').click()
  await page.getByTestId('confirm-close-paper').click()
  await expect(page.getByTestId('paper-empty')).toBeVisible()
  await fits(page)
  expect(problems).toEqual([])
})

test('mobile English paper trading starts locally with no board read, honors viewer changes and stops offline', async ({
  page,
}) => {
  const { problems, paths } = guard(page)
  await page.setViewportSize({ width: 320, height: 760 })
  await page.goto('/v4/?tab=paper&lang=en')
  await expect(page.getByTestId('paper-empty')).toBeVisible()
  expect(paths).toEqual(['?viewer=demo-a&paper=books'])
  await fits(page)
  await page.getByTestId('paper-new').click()
  await page.getByTestId('paper-source').fill(wallet(0))
  await expect(page.getByTestId('confirm-paper')).toBeDisabled()
  await page.getByTestId('paper-source').fill(wallet(6))
  await page.getByTestId('mode-forward').click()
  await page.getByTestId('paper-delaySeconds').selectOption('300')
  await page.getByTestId('paper-risk').check()
  await page.getByTestId('confirm-paper').click()
  await expect(page.getByTestId('paper-card')).toHaveCount(1)
  await expect(page.getByTestId('advance-paper')).toBeDisabled()
  await expect(page.getByTestId('paper-summary')).toContainText('Start recorded')
  await fits(page)
  await page.getByTestId('viewer').click()
  await page.getByTestId('demo-b').click()
  await expect(page.getByTestId('paper-empty')).toBeVisible()
  await page.getByTestId('viewer').click()
  await page.getByTestId('demo-a').click()
  await expect(page.getByTestId('paper-card')).toHaveCount(1)
  await page.getByTestId('end-paper').click()
  await page.getByTestId('confirm-close-paper').click()
  await expect(page.getByTestId('paper-card')).toContainText('Stopped')
  await expect(page.getByTestId('advance-paper')).toHaveCount(0)
  await page.getByTestId('end-paper').click()
  await page.getByTestId('confirm-close-paper').click()
  await expect(page.getByTestId('paper-empty')).toBeVisible()
  await page.getByTestId('paper-new').click()
  await page.getByTestId('paper-source').fill(wallet(6))
  await page.getByTestId('paper-risk').check()
  await page.getByTestId('confirm-paper').click()
  await expect(page.getByRole('dialog')).toContainText('Could not verify public trades')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('paper-empty')).toBeVisible()
  expect(paths.every((q) => !q || q.includes('paper=books'))).toBe(true)
  expect(problems).toEqual([])
})
