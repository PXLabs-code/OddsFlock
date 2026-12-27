import { expect, test, type Page } from '@playwright/test'
import { formatUnits } from 'viem'
import { catalogue } from '../src/v3/catalogue'
import { publicV3 } from '../src/v3/config'
import { attachBrowserEvm } from './v3-harness/browser-evm'
import { loopback, signInWallet } from './wallet-fixture'

// Do not persist SIWE requests or session cookies in Playwright traces.
test.use({ trace: 'off', serviceWorkers: 'block', reducedMotion: 'reduce' })
test.beforeEach(async ({ baseURL }) => {
  test.skip(!baseURL || !loopback(baseURL), 'Only run the wallet fixture against a loopback app')
})
type Bridge = Awaited<ReturnType<typeof attachBrowserEvm>>
type Action = NonNullable<Bridge['controls']['action']>

async function fits(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow, 'The trading surface must fit the current viewport').toBeLessThanOrEqual(0)
}

async function scenario(page: Page, en: boolean, run: (fx: Bridge, marketId: number) => Promise<void>) {
  const index = catalogue.findIndex((m, i) => i >= 2 && m.closesAt > Date.now() / 1000 + 180)
  expect(index, 'The pinned catalogue needs an open V3 market').toBeGreaterThanOrEqual(2)
  const marketId = index + 1
  const fx = await attachBrowserEvm(page)
  try {
    // This is the display-only candles endpoint. The market, quote, wallet,
    // preflight and receipt paths all use the isolated EVM and actual handlers.
    await page.route('**/api/v3/history/**', async (route) => {
      const url = new URL(route.request().url())
      expect(loopback(url.href)).toBe(true)
      const asset = url.searchParams.get('asset'),
        range = url.searchParams.get('range')
      const end = Math.floor(Date.now() / 1000) - 120
      const target = BigInt(catalogue[index].targetE8)
      const step = range === '1D' ? 900 : range === '1W' ? 3600 : 21600
      const points = Array.from({ length: 24 }, (_, i) => ({
        time: end - (23 - i) * step,
        priceE8: String((target * BigInt(9980 + ((i * 7) % 45))) / 10000n),
      }))
      await route.fulfill({
        json: {
          asset,
          range,
          source: 'Coinbase Exchange',
          url: 'https://api.exchange.coinbase.com/products/' + asset + '-USD/candles',
          points,
        },
      })
    })
    await page.goto((en ? './en/' : './') + '?market=' + marketId)
    await expect(page.locator('#price .vx-title')).toContainText('#' + marketId, { timeout: 25000 })
    await expect(page.locator('#order #vx-shares')).toBeVisible()
    await fits(page)
    expect(fx.wallet.calls).toEqual([])
    await signInWallet(page)
    await expect(page.locator('.ax-head .top-wallet')).toHaveAttribute('data-verified', 'true')
    await expect(page.locator('#order .vx-faucet')).toBeEnabled()
    expect(fx.wallet.calls.filter((v) => v === 'personal_sign')).toHaveLength(1)
    expect(fx.controls.calls).toBe(0)
    expect((await fx.portfolio(marketId)).balanceMicro).toBe('0')
    await run(fx, marketId)
    expect(fx.failures).toEqual([])
  } finally {
    await fx.stop()
  }
}

function trading(page: Page, fx: Bridge) {
  const order = page.locator('#order')
  const dialog = page.locator('.vx-dialog')
  const review = async (action: Action) => {
    fx.controls.action = action
    const button = order.locator(action === 'faucet' ? '.vx-faucet' : '.vx-primary')
    await expect(button).toBeEnabled()
    await button.click()
    await expect(dialog).toBeVisible()
  }
  const confirm = async () => {
    const before = fx.controls.calls
    const button = dialog.getByRole('button', { name: /在钱包中确认|Confirm in wallet/ })
    await expect(button).toBeDisabled()
    await expect(dialog).toContainText('Base Vibenet · 84538453')
    await expect(dialog).toContainText('0 ETH')
    await dialog.locator('details summary').click()
    await expect(dialog.locator('details code').first()).toHaveText(publicV3.address)
    expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
    await dialog.locator('details summary').click()
    await dialog.getByRole('checkbox').check()
    expect(fx.controls.calls).toBe(before)
    await button.click()
  }
  const close = async () => {
    await dialog.locator('button.ax-secondary').click()
    await expect(dialog).toBeHidden()
  }
  const confirmed = async (action: Action) => {
    const before = fx.sent.length
    await confirm()
    await expect(dialog).toContainText(/交易已确认|Transaction confirmed/)
    expect(fx.sent).toHaveLength(before + 1)
    const tx = fx.sent[before]
    expect(tx).toMatchObject({ action, value: 0n })
    await expect(dialog.locator('code.vx-hash')).toHaveText(tx.hash)
    const receipt = await fx.inspect(tx.hash)
    expect(receipt).toMatchObject({ action, status: 'confirmed', from: fx.owner, hash: tx.hash })
    expect(BigInt(receipt.confirmations)).toBeGreaterThanOrEqual(2n)
    await close()
    return receipt
  }
  return { order, dialog, review, confirm, close, confirmed }
}

test('V3 wallet login, faucet, exact buy and partial sell reconcile after refresh', async ({ page }) => {
  await scenario(page, false, async (fx, marketId) => {
    const { order, dialog, review, confirmed } = trading(page, fx)
    const plot = page.locator('#price').getByRole('slider')
    await plot.press('Home')
    await expect(plot).toHaveAttribute('aria-valuenow', '0')
    await plot.press('End')
    await expect(plot).toHaveAttribute('aria-valuenow', '23')
    await expect(order.locator('.vx-primary')).toBeDisabled()
    await review('faucet')
    await expect(dialog).toContainText('10,000 pxUSDC')
    expect((await confirmed('faucet')).amountMicro).toBe('10000000000')
    await expect(order.locator('.vx-faucet')).toHaveCount(0)
    const quantity = order.locator('#vx-shares')
    for (const raw of ['100000', '1.5', '1e2', '-3', 'abc', '01']) {
      await quantity.fill(raw)
      await expect(quantity).toHaveValue(raw)
      await expect(order.locator('.vx-primary')).toBeDisabled()
    }
    await quantity.fill('100')
    await expect(order.locator('.vx-qtylabel')).toContainText('10,000 pxUSDC')
    const shares = order.locator('#vx-shares')
    await shares.fill('10001')
    await expect(shares).toHaveAttribute('aria-invalid', 'true')
    await expect(order.locator('.vx-primary')).toBeDisabled()
    await order.locator('.vx-presets').getByRole('button', { name: '100', exact: true }).click()
    await expect(order.locator('.vx-summary')).toContainText('50.125 pxUSDC')
    await review('buy')
    await expect(dialog).toContainText('买入 100 YES')
    await expect(dialog).toContainText('市场 #' + marketId)
    await expect(dialog).toContainText('50.125 pxUSDC')
    const buy = await confirmed('buy')
    expect(buy).toMatchObject({
      marketId,
      shares: '100',
      nonce: '0',
      side: 'YES',
      amountMicro: '50125000',
    })
    await expect(order.locator('.vx-qtylabel')).toContainText('9,949.875 pxUSDC')
    await order.getByRole('button', { name: '卖出', exact: true }).click()
    await shares.fill('101')
    await expect(order.locator('.vx-primary')).toBeDisabled()
    await expect(order).toContainText('可卖份额不足')
    await shares.fill('25')
    await expect(order.locator('.vx-summary')).toContainText('75 YES')
    await review('sell')
    await expect(dialog).toContainText('卖出 25 YES')
    const sold = await confirmed('sell')
    expect(sold).toMatchObject({ marketId, shares: '25', nonce: '1', side: 'YES' })
    const expected = 10_000_000_000n - BigInt(buy.amountMicro!) + BigInt(sold.amountMicro!)
    const wallet = await fx.portfolio(marketId)
    expect(wallet.balanceMicro).toBe(String(expected))
    expect(wallet.positions[0]).toMatchObject({ yes: '75', no: '0', claimed: false })
    await page.locator('.ax-menu a[href$="/positions/"]').click()
    await expect(page.locator('.vx-position')).toContainText('75 YES · 0 NO')
    await page.reload()
    await expect(page.locator('.vx-position')).toContainText('75 YES · 0 NO')
    await expect(page.locator('.vx-card-balance')).toContainText(
      formatUnits(expected, 6).replace(/^(\d)(\d{3})/, '$1,$2'),
    )
    await expect(page.locator('.vx-record')).toHaveCount(3)
    await fits(page)
    const latest = page.locator('.vx-record').first()
    await expect(latest).toContainText('已确认')
    await latest.getByRole('link').click()
    await expect(page.locator('.vx-proof')).toContainText('已核对链上成交')
    await expect(page.locator('.vx-proof')).toContainText('25 YES')
    await expect(page.locator('.vx-proof')).toContainText(sold.inputHash)
    await expect(page.locator('.vx-proof')).toContainText(sold.inclusion.hash)
    await fits(page)
    expect(fx.controls.calls).toBe(3)
    expect(fx.wallet.calls.filter((v) => v === 'personal_sign')).toHaveLength(1)
  })
})

test('V3 fails closed on changed calldata, wallet rejection and a missing response hash', async ({
  page,
}) => {
  await scenario(page, true, async (fx, marketId) => {
    const { order, dialog, review, confirm, close, confirmed } = trading(page, fx)
    fx.controls.fault = 'calldata'
    await review('faucet')
    await expect(dialog.getByRole('alert')).toContainText('mismatch')
    await expect(dialog.getByRole('checkbox')).toHaveCount(0)
    expect(fx.controls.calls).toBe(0)
    await close()
    fx.controls.fault = 'network'
    await review('faucet')
    await confirm()
    await expect(dialog.getByRole('alert')).toContainText(/Base Vibenet|network|testnet/)
    expect(fx.controls.calls).toBe(0)
    await close()
    fx.controls.fault = 'reject'
    await review('faucet')
    await confirm()
    await expect(dialog.getByRole('alert')).toContainText('declined in your wallet')
    expect(fx.sent).toHaveLength(0)
    expect((await fx.portfolio()).faucetClaimed).toBe(false)
    await close()
    fx.controls.fault = undefined
    await review('faucet')
    const faucet = await confirmed('faucet')
    await expect(order.locator('.vx-faucet')).toHaveCount(0)
    const quantity = order.locator('#vx-shares')
    for (const raw of ['100000', '1.5', '1e2', '-3', 'abc', '01']) {
      await quantity.fill(raw)
      await expect(quantity).toHaveValue(raw)
      await expect(order.locator('.vx-primary')).toBeDisabled()
    }
    await quantity.fill('100')
    await order.locator('[data-side="NO"]').click()
    await order.locator('#vx-shares').fill('10')
    fx.controls.fault = 'missingHash'
    await review('buy')
    await expect(dialog).toContainText('Buy 10 NO')
    await confirm()
    await expect(dialog.getByRole('alert')).toContainText('pending activity')
    await close()
    fx.controls.fault = undefined
    const sent = fx.sent.at(-1)!
    expect(sent).toMatchObject({ action: 'buy', marketId, yes: false, shares: 10n })
    await page.reload()
    await expect(order.locator('.vx-qtylabel')).toContainText('9,994.')
    await review('buy')
    await expect(dialog.getByRole('alert')).toContainText('pending activity')
    await expect(dialog.getByRole('checkbox')).toHaveCount(0)
    expect(fx.controls.calls).toBe(3)
    expect(fx.sent).toHaveLength(2)
    await dialog.getByRole('link', { name: 'Portfolio & pending activity' }).click()
    const pending = page.locator('.vx-pending')
    await expect(pending).toBeVisible()
    await fits(page)
    await expect(page.locator('.vx-position')).toContainText('0 YES · 10 NO')
    await pending.getByRole('textbox').fill(faucet.hash)
    await pending.getByRole('button', { name: 'Check & update' }).click()
    await expect(page.locator('.vx-note[role=status]')).toContainText('mismatch')
    await pending.getByRole('textbox').fill(sent.hash)
    await pending.getByRole('button', { name: 'Check & update' }).click()
    await expect(pending).toHaveCount(0)
    await expect(page.locator('.vx-record')).toHaveCount(2)
    await expect(page.locator('.vx-record').first()).toContainText('Confirmed')
    await page.reload()
    await expect(page.locator('.vx-record').first()).toContainText('Confirmed')
    expect((await fx.portfolio(marketId)).nonce).toBe('1')
    expect(fx.controls.calls).toBe(3)
    expect(fx.sent).toHaveLength(2)
  })
})

test('a failed market refresh cancels checked consent. Recovery can only reread the book', async ({
  page,
}) => {
  await scenario(page, true, async (fx) => {
    const { dialog, review, close } = trading(page, fx)
    await review('faucet')
    const check = dialog.getByRole('checkbox')
    await check.check()
    await expect(dialog.getByRole('button', { name: /Confirm in wallet/ })).toBeEnabled()
    const attempts: number[] = []
    await page.route('**/api/v3/markets/**', async (r) => {
      attempts.push(Date.now())
      if (attempts.length > 1) return r.fallback()
      await r.fulfill({
        status: 503,
        headers: { 'retry-after': '10' },
        json: { error: { code: 'RPC_UNAVAILABLE' } },
      })
    })
    const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await refresh()
    await expect(dialog.getByRole('alert')).toContainText('Quote, block or nonce changed')
    await expect(check).toHaveCount(0)
    await close()
    const alert = page.locator('main .vx-note[role=alert]')
    await expect(alert).toContainText('Trading paused')
    await expect(alert.getByRole('button')).toBeDisabled()
    await expect(page.locator('#order .vx-faucet')).toBeDisabled()
    await refresh()
    await expect.poll(() => attempts.length, { timeout: 16000 }).toBe(2)
    expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(9900)
    await expect(page.locator('#order .vx-faucet')).toBeEnabled()
    await expect(dialog).toBeHidden()
    expect(fx.controls.calls).toBe(0)
    expect(fx.sent).toHaveLength(0)
    await review('faucet')
    await expect(check).not.toBeChecked()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(dialog).toBeHidden()
  })
})
