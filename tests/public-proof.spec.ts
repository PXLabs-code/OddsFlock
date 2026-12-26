// PX_PUBLIC_READS=1 PX_URL=http://127.0.0.1:3517/ npx playwright test tests/public-proof.spec.ts --workers=1 --project=desktop --project=mobile
import { readFile } from 'node:fs/promises'
import { devices, expect, test, type Page, type Request } from '@playwright/test'
import { decodeFunctionData, encodeFunctionData } from 'viem'
import { abi, runtimeHash } from '../src/web3/contract'
import { moderato } from '../src/web3/deployment'
import { experiment } from '../src/web3/proof'

test.skip(process.env.PX_PUBLIC_READS !== '1', 'Opt in to anonymous reads from the public Moderato RPC')
test.use({
  trace: 'off',
  acceptDownloads: true,
  serviceWorkers: 'block',
  storageState: { cookies: [], origins: [] },
  // The mobile Chromium project has iPhone 13 dimensions, touch and mobile viewport emulation.
  userAgent: async ({ isMobile, browserName, userAgent }, provide) => {
    await provide(isMobile && browserName === 'chromium' ? devices['iPhone 13'].userAgent : userAgent)
  },
})

const rpc = 'https://rpc.moderato.tempo.xyz/'
const reads = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_call',
])
type Call = { id: number; method: string; params?: unknown[] }
const contracts = [moderato.address, experiment.contract].map((s) => s.toLowerCase())
function calls(req: Request): Call[] {
  if (req.url() !== rpc || req.method() !== 'POST') return []
  const body = req.postDataJSON()
  return Array.isArray(body) ? body : [body]
}
function readOnly({ method, params }: Call) {
  if (!reads.has(method)) return false
  if (method !== 'eth_call') return true
  const target = params?.[0] as { to: string; data: `0x${string}` }
  if (!contracts.includes(target.to.toLowerCase())) return false
  const { functionName } = decodeFunctionData({ abi, data: target.data })
  return abi.some(
    (item) => item.type === 'function' && item.name === functionName && item.stateMutability === 'view',
  )
}

async function anonymous(page: Page, baseURL: string | undefined, path: string) {
  if (!baseURL) throw Error('Set PX_URL to the running app')
  const url = new URL(path, baseURL)
  const problems: string[] = []
  const requests: Call[] = []
  page.on('pageerror', (err) => problems.push(err.message))
  await page.route('**/*', async (route) => {
    const req = route.request()
    const dest = new URL(req.url())
    if (dest.origin === url.origin && !dest.pathname.includes('/api/wallet/')) return route.continue()
    if (req.url() === rpc) {
      if (req.method() === 'OPTIONS') return route.continue()
      const batch = calls(req)
      if (batch.length && batch.every(readOnly)) {
        requests.push(...batch)
        return route.continue()
      }
    }
    problems.push('Blocked unexpected request to ' + dest.origin + dest.pathname)
    return route.abort('blockedbyclient')
  })
  const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 60000 })
  expect(response?.status()).toBe(200)
  expect(await page.evaluate(() => 'ethereum' in window || 'okxwallet' in window)).toBe(false)
  const check = async () => {
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect((await page.context().cookies()).some((c) => c.name.includes('px-wallet'))).toBe(false)
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(0)
    expect(requests.some((c) => c.method === 'eth_chainId')).toBe(true)
    expect(problems).toEqual([])
  }
  return { check, requests }
}
function px(cents: number) {
  return (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

test('anonymous markets use a real block quote and fill a keyboard-selected order without a wallet', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(110000)
  const { check } = await anonymous(page, baseURL, './web3/')
  await expect(page.locator('.chain-heading select')).toHaveValue(String(moderato.chain))
  await expect(page.locator('.chain-contract')).toContainText(/已核验合约|Verified code/, {
    timeout: 40000,
  })
  await expect(page.locator('.chain-credits strong')).toContainText('—')
  await expect(page.locator('.chain-footer a')).toHaveAttribute('href', new RegExp(moderato.address, 'i'))
  const open = page
    .locator('.chain-market')
    .filter({ has: page.locator('.chain-state:not(.halt):not(.done)') })
    .first()
  await expect(
    open,
    'A live round is required for quotes. This test never opens or settles rounds.',
  ).toBeVisible()
  if ((await open.getAttribute('aria-pressed')) !== 'true') await open.click()
  const market = BigInt((await open.getAttribute('data-market'))!)
  const ticket = page.locator('.chain-ticket')
  const math = ticket.locator('.ticket-math')
  await expect(math).toContainText('¢', { timeout: 24000 })
  await expect(ticket.locator('#chain-shares')).toHaveValue('100')
  await expect(page.locator('.chain-header a[href*="/web3/receipts/"]')).toBeVisible()
  const slider = page.getByRole('slider')
  const output = page.locator('.depth-output')
  await slider.focus()
  await slider.press('End')
  await expect(output).toContainText('10,000 YES')
  const up = await slider.getAttribute('aria-valuetext')
  await slider.press('ArrowLeft')
  await expect(slider).toHaveValue('9950')
  await slider.press('Home')
  await expect(slider).toHaveValue('-10000')
  await expect(output).toContainText('10,000 NO')
  await expect(slider).not.toHaveAttribute('aria-valuetext', up!)
  const projected = await page.locator('.chain-depth .row b').innerText()
  await expect(ticket.locator('#chain-shares')).toHaveValue('100')
  const calldata = encodeFunctionData({ abi, functionName: 'quote', args: [market, false, true, 10000n] })
  const matches = (call: Call) =>
    call.method === 'eth_call' && (call.params?.[0] as { data: string }).data === calldata
  const [result] = await Promise.all([
    page.waitForResponse((r) => calls(r.request()).some(matches), { timeout: 22000 }),
    output.getByRole('button').click(),
  ])
  expect(result.ok()).toBe(true)
  const query = calls(result.request()).find(matches)!
  expect(query.params?.[1]).toMatch(/^0x[0-9a-f]+$/i)
  const json = await result.json()
  const quote = (Array.isArray(json) ? json : [json]).find((r) => r.id === query.id)
  expect(quote.result).toMatch(/^0x[0-9a-f]{64}$/i)
  const cost = Number(BigInt(quote.result))
  expect(cost).toBeGreaterThan(0)
  expect(cost).toBeLessThanOrEqual(1000000)
  await expect(output).toContainText(px(cost) + ' PX')
  await expect(ticket.locator('#chain-shares')).toHaveValue('10000')
  await expect(ticket.locator('.w3-sides .no')).toHaveAttribute('aria-pressed', 'true')
  await expect(math.locator('.chain-impact')).toContainText('→ ' + projected)
  await expect(math).toContainText(px(cost) + ' PX')
  await expect(math.locator('.w3-profit')).toContainText('+' + px(1000000 - cost) + ' PX')
  await expect(ticket.locator('.sign-button')).toBeVisible()
  await expect(ticket.locator('.chain-submit')).toHaveCount(0)
  await check()
})

// Public, fixed seven-step session, independent of the active markets and their reserves.
// Columns are block, UTC seconds, gas used, change in cents, balance in cents, and historical YES.
const ledger = [
  [50934406, 1798319626, 10130691, 0, 0, 0],
  [50934413, 1798319630, 530068, 1000000, 1000000, 0],
  [50934418, 1798319633, 3313269, 0, 1000000, 0],
  [50934427, 1798319637, 821228, -6212, 993788, 100],
  [50934434, 1798319641, 77596, 2176, 995964, 65],
  [50934773, 1798319823, 286424, 0, 995964, 65],
  [50934780, 1798319827, 542050, 6500, 1002464, 65],
] as const

test('anonymous receipts verify seven live transactions and export the same ledger as JSON', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(110000)
  const { check, requests } = await anonymous(page, baseURL, './web3/receipts/')
  await expect(page.locator('.proof-ok')).toBeVisible({ timeout: 40000 })
  await expect(page.locator('.proof-stats b')).toHaveText([
    '10,000.00 PX',
    '10,024.64 PX',
    '+24.64 PX',
    '7 / 7',
  ])
  const rows = page.locator('button.proof-row')
  await expect(rows).toHaveCount(ledger.length)
  const details = page.locator('.proof-inspect')
  for (const [i, [block, seconds, gas, delta, cash, yes]] of ledger.entries()) {
    const hash = experiment.steps[i].hash
    for (const method of ['eth_getTransactionByHash', 'eth_getTransactionReceipt']) {
      expect(
        requests.some((c) => c.method === method && c.params?.[0] === hash),
        method + ' ' + hash,
      ).toBe(true)
    }
    const row = rows.nth(i)
    const time = new Date(seconds * 1000).toISOString().slice(11, 19)
    await expect(row.locator('small')).toHaveText(time)
    await expect(row.locator(':scope > strong')).toHaveText(
      delta ? (delta > 0 ? '+' : '−') + px(Math.abs(delta)) : '—',
    )
    await expect(row.locator(':scope > span:last-child')).toHaveText(px(cash))
    await row.click()
    await expect(row).toHaveAttribute('aria-pressed', 'true')
    await expect(details.locator('a[href*="/tx/"]')).toHaveAttribute(
      'href',
      'https://tempo.com/explorer/tx/' + hash + '/?chain=testnet',
    )
    const values = details.locator('dl').first().locator('dd')
    await expect(values.nth(1)).toHaveText('#' + block)
    await expect(values.nth(2)).toHaveText(time)
    await expect(values.nth(3)).toHaveText(gas.toLocaleString('en-US'))
    await expect(values.nth(4)).toHaveText(i === 6 ? /65 份已兑付|65 redeemed/ : String(yes))
  }
  await details.locator('summary').click()
  await expect(details.locator('code')).toHaveText(runtimeHash)
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /导出 JSON|Export JSON/ }).click(),
  ])
  expect(file.suggestedFilename()).toBe('PredictX-Moderato-receipts.json')
  const data = JSON.parse(await readFile(await file.path(), 'utf8'))
  expect(data.height).toMatch(/^\d+$/)
  expect(Number(data.height)).toBeGreaterThanOrEqual(ledger[6][0])
  await expect(page.locator('.proof-verification')).toContainText(data.height)
  expect(data).toEqual({
    network: 'Tempo Moderato',
    chainId: 42431,
    account: experiment.user,
    contract: experiment.contract,
    runtimeHash,
    units: 'PX cents, whole shares, UTC milliseconds',
    height: data.height,
    steps: ledger.map(([block, at, gas, delta, cashCents, yes], i) => ({
      ...experiment.steps[i],
      block: String(block),
      at: at * 1000,
      gas: String(gas),
      delta: String(delta),
      cashCents: String(cashCents),
      yes: String(yes),
    })),
  })
  await check()
})
