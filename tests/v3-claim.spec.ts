import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import type { V3Evidence } from '../src/v3/types'
import { attachBrowserEvm } from './v3-harness/browser-evm'
import { loopback, signInWallet } from './wallet-fixture'

test.use({ trace: 'off', serviceWorkers: 'block', reducedMotion: 'reduce' })

test('V3 reuses the signed BTC observation, settles NO and pays 40 shares exactly once', async ({
  page,
  baseURL,
}) => {
  test.skip(!baseURL || !loopback(baseURL), 'The wallet fixture is restricted to loopback')
  const source = JSON.parse(readFileSync('docs/evidence/btc-vibenet.json', 'utf8')) as V3Evidence
  const fx = await attachBrowserEvm(page, 'btc-claim')
  try {
    // The historical chart is independent of the signed settlement evidence.
    await page.route('**/api/v3/history/**', (route) => route.fulfill({ status: 503 }))
    await page.goto('./?market=2')
    const order = page.locator('#order')
    const panel = order.locator('.vx-resolution')
    const dialog = page.locator('.vx-dialog')
    await expect(panel).toContainText('BTC ≥ $50,090', { timeout: 25000 })
    await expect(panel).toContainText('$49,176.93')
    await signInWallet(page)
    await expect(panel).toContainText('0 YES · 40 NO')
    const before = await fx.portfolio(2)
    expect(before.positions[0]).toMatchObject({ no: '40', claimed: false, payoutMicro: '0' })

    const review = async (action: 'settle' | 'claim') => {
      const sent = fx.sent.length
      fx.controls.action = action
      const title = action === 'settle' ? '提交结算' : '领取结算款'
      await order.getByRole('button', { name: title, exact: true }).click()
      await expect(dialog).toContainText('市场 #2')
      await expect(dialog).toContainText('BTC ≥ $50,090')
      await expect(dialog).toContainText('0 ETH')
      if (action === 'settle') {
        await expect(dialog).toContainText('$49,176.93')
        await expect(dialog.locator('dd', { hasText: /^#1$/ })).toHaveCount(1)
        await expect(dialog.locator('dd', { hasText: /^NO$/ })).toHaveCount(1)
      } else await expect(dialog).toContainText('40 pxUSDC')
      const send = dialog.getByRole('button', { name: /在钱包中确认/ })
      await expect(send).toBeDisabled()
      await dialog.getByRole('checkbox').check()
      expect(fx.controls.calls).toBe(sent)
      await send.click()
      await expect(dialog).toContainText('交易已确认', { timeout: 20000 })
      expect(fx.sent).toHaveLength(sent + 1)
      const tx = fx.sent[sent]
      expect(tx).toMatchObject({ action, marketId: 2, value: 0n })
      await expect(dialog.locator('.vx-hash')).toHaveText(tx.hash)
      const receipt = await fx.inspect(tx.hash)
      expect(receipt).toMatchObject({
        hash: tx.hash,
        from: fx.owner,
        marketId: 2,
        action,
        status: 'confirmed',
      })
      expect(BigInt(receipt.confirmations)).toBeGreaterThanOrEqual(2n)
      await dialog.getByRole('button', { name: '关闭', exact: true }).last().click()
      await expect(dialog).toBeHidden()
      return receipt
    }

    const settled = await review('settle')
    expect(settled).toMatchObject({
      sourceMarketId: 1,
      proofHash: source.proofHash,
      priceE8: source.priceE8,
      observedAt: source.candleEndsAt,
      result: 'NO',
    })
    expect(settled.proof).toBeUndefined()
    expect((await fx.portfolio(2)).balanceMicro).toBe(before.balanceMicro)
    await expect(panel).toContainText('待兑付')
    await expect(panel).toContainText('40 pxUSDC')
    expect((await review('claim')).amountMicro).toBe('40000000')
    await expect(panel).toContainText('已领取结算款')
    await page.reload()
    await expect(panel).toContainText('已领取结算款')
    await expect(order.getByRole('button', { name: /提交结算|领取结算款/ })).toHaveCount(0)
    // Repeat the unsigned simulation only. Even another client must be denied.
    const duplicate = await page.evaluate(async (from) => {
      const response = await fetch('/api/v3/prepare/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ from, action: 'claim', marketId: 2 }),
        credentials: 'omit',
        redirect: 'manual',
      })
      return { status: response.status, code: (await response.json()).error?.code }
    }, fx.owner)
    expect(duplicate).toEqual({ status: 409, code: 'NOT_CLAIMABLE' })
    const after = await fx.portfolio(2)
    expect(after.positions[0]).toMatchObject({ no: '40', claimed: true, payoutMicro: '40000000' })
    expect(BigInt(after.balanceMicro) - BigInt(before.balanceMicro)).toBe(40_000_000n)
    expect(fx.controls.calls).toBe(2)
    expect(fx.wallet.calls.filter((name) => name === 'eth_sendTransaction')).toHaveLength(2)
    expect(fx.failures).toEqual([])
  } finally {
    await fx.stop()
  }
})
