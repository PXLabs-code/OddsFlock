import { readFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'
import { createTestClient, http, publicActions, encodeFunctionData, numberToHex } from 'viem'
import { foundry } from 'viem/chains'
import { loopback, setupWallet, signInWallet } from './wallet-fixture'
import { abi } from '../src/web3/contract'

test.use({ trace: 'off' })
const node = createTestClient({
  chain: foundry,
  mode: 'anvil',
  cacheTime: 0,
  transport: http('http://127.0.0.1:8545', { retryCount: 0, fetchOptions: { redirect: 'error' } }),
}).extend(publicActions)

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function screenshot(page: Page, name: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(0)
  if (process.env.PX_SHOTS)
    await page.screenshot({
      path: process.env.PX_SHOTS + '/' + name + '-' + page.viewportSize()?.width + '.png',
      animations: 'disabled',
    })
}
test('EOA → deploy → create → quote → buy/sell → close → resolve → claim using an isolated Anvil', async ({
  page,
  baseURL,
}, info) => {
  test.skip(
    !baseURL || !loopback(baseURL) || process.env.PX_ANVIL !== '1',
    'Requires an explicitly started disposable Anvil and loopback app',
  )
  test.setTimeout(160000)
  page.setDefaultTimeout(18000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const wallet = await setupWallet(page)
  await wallet.fund()
  await page.goto('./')
  await signInWallet(page)
  const dlg = page.getByRole('dialog')
  const confirmed = page.locator('.chain-status.confirmed')
  async function approve(expected: number) {
    const confirm = dlg.getByRole('button', { name: '在钱包中确认', exact: true })
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(dlg).toBeHidden({ timeout: 17000 })
    await expect.poll(() => wallet.transactions.length).toBe(expected)
    if (expected > 1) {
      await expect(confirmed).toContainText(wallet.transactions[expected - 1].slice(-4), {
        timeout: 16000,
      })
    }
  }
  await expect(page.locator('.chain-heading select')).toHaveValue('31337')
  await page.locator('.chain-contract button').click()
  await dlg.getByPlaceholder('0x…').fill(wallet.address)
  await button(page, '检查合约代码').click()
  await expect(dlg.getByRole('alert')).toContainText('不符')
  await button(page, '部署新合约').click()
  await approve(1)
  await expect(page.locator('.chain-contract')).toContainText('已核验合约')
  const { contractAddress: address } = await node.getTransactionReceipt({ hash: wallet.transactions[0] })
  if (!address) throw Error('Missing deployment')
  await page.locator('.chain-contract button').click()
  await dlg.getByRole('button', { name: '收藏', exact: true }).click()
  await expect(dlg.getByText('我的合约收藏')).toBeVisible()
  await button(page, '关闭').click()
  await page.locator('.credit-get').click()
  await approve(2)
  await expect(page.locator('.chain-credits strong')).toContainText('10,000.00')
  await button(page, '创建自定义市场').click()
  await dlg.getByLabel('预测问题').fill('QA 合约结算 · 测试')
  await dlg.getByLabel('结算规则和依据').fill('验证链上支付。仅作本机集成测试。')
  await dlg.getByLabel('初始 YES 概率 (%)').fill('62')
  await button(page, '核对市场').click()
  await approve(3)
  const card = page.locator('.chain-market').first()
  await expect(card).toContainText('QA 合约结算')
  await card.click()
  await expect(page.locator('.chain-ticket .ticket-math')).toContainText('¢')
  // Use a keyboard to check price impact, then transfer the direction and size.
  const slider = page.getByRole('slider')
  await slider.focus()
  await slider.press('Home')
  await expect(page.locator('.depth-output')).toContainText('10,000 NO')
  await page.locator('.depth-output button').click()
  await expect(page.locator('#chain-shares')).toHaveValue('10000')
  await expect(page.locator('.w3-sides .no')).toHaveAttribute('aria-pressed', 'true')
  await card.click()
  await page.locator('#chain-shares').fill('360')
  await expect(page.locator('.chain-ticket .ticket-math')).toContainText('62.43¢')
  await expect(page.locator('.chain-impact')).toContainText('62.84%')
  // A quote from the wrong reserve snapshot may look plausible. The ticket must block it.
  const input = encodeFunctionData({ abi, functionName: 'quote', args: [1n, true, true, 361n] })
  const endpoint = 'http://127.0.0.1:8545/**'
  await page.route(endpoint, async (route) => {
    const req = route.request()
    if (req.method() !== 'POST') return route.continue()
    const batch = req.postDataJSON()
    const call = (Array.isArray(batch) ? batch : [batch]).find(
      (c) => c.method === 'eth_call' && c.params?.[0]?.data === input,
    )
    if (!call) return route.continue()
    const response = await route.fetch({ maxRedirects: 0 })
    const json = await response.json()
    const quote = (Array.isArray(json) ? json : [json]).find((c) => c.id === call.id)
    quote.result = numberToHex(22473n, { size: 32 })
    await route.fulfill({ response, json })
  })
  await page.locator('#chain-shares').fill('361')
  await expect(page.locator('.chain-ticket [role=alert]')).toContainText('已阻止下单')
  await expect(page.locator('.chain-submit')).toBeDisabled()
  await page.unroute(endpoint)
  await button(page, '重新报价').click()
  await expect(page.locator('.chain-submit')).toBeEnabled()
  expect(wallet.transactions).toHaveLength(3)
  await page.locator('#chain-shares').fill('10001')
  await expect(page.locator('.chain-ticket [role=alert]')).toContainText('10,000')
  await page.locator('#chain-shares').fill('100')
  await page.locator('.chain-submit').click()
  await expect(dlg).toContainText('最高支付')
  await screenshot(page, 'order-review')
  wallet.rejectTransaction()
  await button(page, '在钱包中确认').click()
  await expect(dlg.getByRole('alert')).toContainText('已取消钱包请求')
  expect(wallet.transactions).toHaveLength(3)
  wallet.rejectTransaction(false)
  await approve(4)
  const position = () =>
    node.readContract({ address, abi, functionName: 'position', args: [1n, wallet.address] })
  await expect.poll(async () => String((await position()).yes)).toEqual('100')
  await page.reload()
  await expect(page.locator('.chain-contract')).toContainText('已核验合约')
  await button(page, '我的持仓').click()
  await expect(page.locator('.chain-positions')).toContainText('100')
  await button(page, '卖出').click()
  await page.locator('#chain-shares').fill('101')
  await expect(page.locator('.chain-ticket [role=alert]')).toContainText('可卖份额不足')
  await page.locator('#chain-shares').fill('35')
  await page.locator('.chain-submit').click()
  await approve(5)
  expect((await position()).yes).toBe(65n)
  await button(page, '暂停交易').click()
  await approve(6)
  await expect(page.locator('#chain-shares')).toHaveCount(0)
  await button(page, '恢复交易').click()
  await approve(7)
  await expect(page.locator('#chain-shares')).toBeVisible()
  // Anvil only. Set the next block to the contract's deadline, never change the host clock.
  const market = await node.readContract({ address, abi, functionName: 'market', args: [1n] })
  if ((await node.getChainId()) !== 31337) throw Error('Local Anvil only')
  await node.setNextBlockTimestamp({ timestamp: market.closesAt + 1n })
  await node.mine({ blocks: 1 })
  await button(page, '刷新区块').click()
  await button(page, '公布 YES').click()
  await approve(8)
  await button(page, '领取结算').click()
  await expect(dlg).toContainText('65.00 PX')
  await approve(9)
  expect(await position()).toMatchObject({ claimed: true, payout: 6500n })
  await expect(page.locator('.chain-ticket')).toContainText('已完成结算')
  await expect(page.locator('.chain-ticket button').filter({ hasText: '领取' })).toHaveCount(0)
  await page.locator('.round-choice').first().click()
  await approve(10)
  await expect(page.locator('.chain-market')).toHaveCount(2)
  await button(page, '交易记录').click()
  await expect(page.locator('.chain-receipt')).toHaveCount(10)
  await expect(page.locator('.chain-receipt').filter({ hasText: '领取结算' })).toContainText('+65.00 PX')
  await expect(page.locator('.chain-receipt').filter({ hasText: '买入' })).toContainText('100 YES · −')
  await expect(page.locator('.chain-receipt').filter({ hasText: '卖出' })).toContainText('35 YES · +')
  await expect(page.locator('.chain-receipt').filter({ hasText: '开启新一轮' })).toContainText('#2')
  await screenshot(page, 'receipts')
  await page.reload()
  await button(page, '交易记录').click()
  await expect(page.locator('.chain-receipt')).toHaveCount(10)
  // A separate read-only source can reconstruct events even without the device journal.
  await button(page, '链上记录').click()
  await expect(page.locator('.chain-log .chain-receipt')).toHaveCount(4)
  await expect(page.locator('.chain-log')).toContainText('−62.12 PX')
  await expect(page.locator('.chain-log')).toContainText('+65.00 PX')
  await screenshot(page, 'chain-history')
  const downloaded = page.waitForEvent('download', { timeout: 10000 })
  await button(page, '导出 CSV').click()
  const file = await downloaded
  const csv = await readFile(await file.path(), 'utf8')
  expect(csv.trim().split('\n')).toHaveLength(5)
  expect(csv).toContain(',buy,1,YES,100,-62.12,')
  expect(csv).toContain(',sell,1,YES,35,21.76,')
  expect(csv).toContain(',claim,1,,,65.00,')
  await button(page, '切换余额可见性').click({ timeout: 10000 })
  await expect(page.locator('.chain-log')).not.toContainText('65.00 PX')
  await expect(button(page, '导出 CSV')).toHaveCount(0)
  await button(page, '切换余额可见性').click({ timeout: 10000 })
  await button(page, '本机提交').click({ timeout: 10000 })
  await expect(page.locator('.chain-receipt')).toHaveCount(10)
  await page.evaluate(() => {
    for (const k of Object.keys(localStorage))
      if (k.startsWith('predictx.tx.')) localStorage.removeItem(k)
  })
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await page.reload({ waitUntil: 'domcontentloaded' })
    expect(res?.status()).toBe(200)
    await expect(page.locator('.chain-contract')).toContainText('已核验合约', { timeout: 15000 })
    await button(page, '交易记录').click()
    await expect(page.locator('.chain-log .chain-receipt')).toHaveCount(4)
    await expect(page.locator('.chain-log')).toContainText('−62.12 PX')
    await expect(page.locator('.chain-credits')).toContainText('10,024.64 PX')
  }
  expect(wallet.transactions).toHaveLength(10)
  expect(errors).toEqual([])
  console.log(info.project.name, 'ten wallet transactions confirmed, 65 PX redeemed')
})
