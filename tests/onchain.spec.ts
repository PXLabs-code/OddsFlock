import { test, expect, type Page } from '@playwright/test'
import {
  decodeFunctionData,
  http,
  isAddressEqual,
  isHex,
  keccak256,
  numberToHex,
  parseEther,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { startLocalEVM } from './local-evm'
import { loopback, setupWallet, signInWallet } from './wallet-fixture'
import { abi, bytecode, runtimeHash } from '../src/eth/contract'
import { SEED, UNIT } from '../src/eth/pricing'
import { vibenet } from '../src/eth/deployment'
import { networks } from '../src/web3/networks'
import { AgentReader } from '../src/agents/markets'
import { execute, safeError, errorPayload } from '../src/agents/execute'
import { operations, queryInput, type Action } from '../src/agents/protocol'

const { address, chain } = vibenet
type Local = Awaited<ReturnType<typeof startLocalEVM>>
async function mined(node: Local, hash: Promise<Hash>) {
  const receipt = await node.waitForTransactionReceipt({ hash: await hash, timeout: 4000 })
  expect(receipt.status).toBe('success')
  return receipt
}
async function attach(page: Page, node: Local) {
  const url = node.chain.rpcUrls.default.http[0]
  expect(loopback(url)).toBe(true)
  const allowed = new Set([
    'eth_chainId',
    'eth_getBlockByNumber',
    'eth_getBalance',
    'eth_getCode',
    'eth_call',
    'eth_getTransactionByHash',
    'eth_getTransactionReceipt',
    'eth_estimateGas',
    'eth_gasPrice',
  ])
  const sent: { hash: Hash; action: Action; value: bigint }[] = []
  const controls: {
    gate?: Promise<void>
    action?: Action
    fault?: 'reject' | 'missingHash' | 'calldata' | 'network'
    calls: number
    transientReceiptFailures: number
  } = { calls: 0, transientReceiptFailures: 0 }
  const failures: string[] = []
  page.on('pageerror', (e) => failures.push(e.message))
  const wallet = await setupWallet(page, {
    localOrder: async (raw) => {
      controls.calls++
      try {
        await controls.gate
        if (controls.fault === 'reject') return { error: { code: 4001, message: 'Rejected' } }
        const tx = raw as { from: Address; to: Address; chainId: Hex; value: Hex; data: Hex }
        expect(Object.keys(tx).sort()).toEqual(['chainId', 'data', 'from', 'to', 'value'])
        expect(tx.chainId).toBe(numberToHex(chain))
        expect(isAddressEqual(tx.from, owner) && isAddressEqual(tx.to, address)).toBe(true)
        expect(isHex(tx.data) && isHex(tx.value)).toBe(true)
        const decoded = decodeFunctionData({ abi, data: tx.data })
        expect(decoded.functionName).toEqual(controls.action)
        const value = BigInt(tx.value)
        expect(value).toEqual(
          decoded.functionName === 'buy'
            ? decoded.args[3]
            : decoded.functionName === 'openRound'
              ? SEED
              : 0n,
        )
        expect(value <= SEED).toBe(true)
        const receipt = await mined(
          node,
          node.sendTransaction({ account: owner, to: address, data: tx.data, value }),
        )
        sent.push({ hash: receipt.transactionHash, action: controls.action!, value })
        return { value: controls.fault === 'missingHash' ? null : receipt.transactionHash }
      } catch (e) {
        failures.push(String(e))
        return { error: { code: -32000, message: 'Local fixture failed' } }
      }
    },
  })
  const owner: Address = wallet.address
  await node.setBalance({ address: owner, value: parseEther('1') })
  await node.impersonateAccount({ address: owner })
  const deployed = await mined(node, node.deployContract({ abi, bytecode }))
  const runtime = await node.getCode({ address: deployed.contractAddress! })
  expect(keccak256(runtime!)).toBe(runtimeHash)
  await node.setCode({ address, bytecode: runtime! })
  // Round 1 began in the past. Hold both the winning shares and LP position to
  // test settlement in the UI without altering any browser clock or production deadline.
  const firstRound = await mined(
    node,
    node.writeContract({
      account: owner,
      abi,
      address,
      functionName: 'openRound',
      args: [1n],
      value: SEED,
    }),
  )
  const amount = await node.readContract({
    abi,
    address,
    functionName: 'quote',
    args: [1n, true, true, 2500n],
  })
  const deadline = (await node.getBlock()).timestamp + 90n
  await mined(
    node,
    node.writeContract({
      account: owner,
      abi,
      address,
      functionName: 'buy',
      args: [1n, true, 2500n, amount, deadline, 0n],
      value: amount,
    }),
  )
  await node.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000)) - 2n })
  for (const kind of [2n, 3n])
    await mined(
      node,
      node.writeContract({ abi, address, functionName: 'openRound', args: [kind], value: SEED }),
    )

  // Read-only browser RPC requests are routed to this local node. No external fetch.
  await page.route(networks[chain].rpc + '/**', async (route) => {
    const request = route.request()
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, OPTIONS',
    }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    const payload = request.postDataJSON()
    const batch = Array.isArray(payload) ? payload : [payload]
    if (!batch.length || batch.length > 5 || batch.some(({ method }) => !allowed.has(method))) {
      failures.push('Blocked unsupported RPC')
      return route.abort()
    }
    if (
      controls.transientReceiptFailures &&
      batch.some(({ method }) => method === 'eth_getTransactionReceipt')
    ) {
      controls.transientReceiptFailures--
      return route.fulfill({ headers, status: 503, body: 'Temporary RPC failure' })
    }
    // Reverse responses to ensure the transport matches IDs and never relies on array order.
    const responses = await Promise.all(
      batch.map(async ({ method, id, params }) => {
        try {
          const result =
            method === 'eth_chainId' && controls.fault === 'network'
              ? '0x1'
              : await node.transport.request({ method, params })
          return { jsonrpc: '2.0', id, result }
        } catch (e) {
          return { jsonrpc: '2.0', id, error: { code: -32000, message: String(e) } }
        }
      }),
    )
    await route.fulfill({ headers, json: Array.isArray(payload) ? responses.reverse() : responses[0] })
  })
  const transport = http(url, { retryCount: 0, timeout: 4000, fetchOptions: { redirect: 'error' } })
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request()
    const path = new URL(req.url())
    const key = operations.find((op) => op.path === path.pathname)?.key
    if (!key) return route.fallback()
    const raw = req.method() === 'GET' ? queryInput(key, path.searchParams) : req.postDataJSON()
    try {
      const response = await execute(key, raw, () => AgentReader.open(transport))
      if (controls.fault === 'calldata' && 'transaction' in response) response.transaction.data = '0x00'
      await route.fulfill({ json: response })
    } catch (e) {
      const error = safeError(e)
      await route.fulfill({ status: error.status, json: errorPayload(error) })
    }
  })
  return { controls, wallet, sent, owner, failures, firstRound: firstRound.transactionHash }
}
test.beforeEach(async ({ baseURL }) =>
  test.skip(!baseURL || !loopback(baseURL), 'Local wallet and EVM only'),
)
async function fixture(
  page: Page,
  run: (scope: Awaited<ReturnType<typeof attach>> & { node: Local }) => Promise<void>,
) {
  let stop: () => void = () => {}
  try {
    const node = await startLocalEVM(
      (close) => {
        stop = close
      },
      undefined,
      Math.floor(Date.now() / 1000) - 90_000,
    )
    const scope = await attach(page, node)
    await page.goto('./web3/?lang=zh')
    await expect(page.locator('.ax-status.ready')).toBeVisible()
    expect(scope.wallet.calls).toEqual([])
    await signInWallet(page)
    await expect(page.locator('.et-actions button')).toContainText('核对订单')
    try {
      await run({ ...scope, node })
    } finally {
      expect(scope.failures).toEqual([])
    }
  } finally {
    stop()
  }
}
const review = (page: Page) => page.locator('.et-dialog')
async function confirm(page: Page) {
  const dialog = review(page)
  await expect(dialog.locator('code').nth(1)).toHaveText(address)
  await expect(dialog.locator('.et-send')).toBeDisabled()
  await dialog.getByRole('checkbox').check()
  await expect(dialog.locator('.et-send')).toBeEnabled()
  await dialog.locator('.et-send').click()
}
const close = async (page: Page) => {
  await review(page).getByRole('button', { name: '关闭', exact: true }).click()
  await expect(review(page)).toBeHidden()
}
const fits = async (page: Page) =>
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll('.et-dialog')].every((el) => el.scrollWidth <= el.clientWidth + 1),
    ),
  ).toBe(true)
const verified = async (page: Page) => {
  await expect(review(page).getByRole('heading')).toHaveText('交易已核验', { timeout: 18000 })
  await fits(page)
  await close(page)
}
test('wallet signs local ETH orders, reloads receipts, sells, settles, claims and funds the next round', async ({
  page,
}, info) => {
  test.setTimeout(110000)
  await fixture(page, async ({ controls, sent, node, owner }) => {
    const button = page.locator('.et-actions button')
    await expect(page.locator('.ax-entry.is-active')).toContainText('5 个地址')
    await page.locator('.et-slippage button').nth(1).click()
    await button.click()
    await expect(review(page)).toContainText('最高支出')
    await expect(review(page)).toContainText('100 YES')
    await fits(page)
    await expect(page.locator('[data-sonner-toaster]:visible')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('review.png') })
    controls.action = 'buy'
    await confirm(page)
    await verified(page)
    expect(sent).toHaveLength(1)
    expect(sent[0].value).toBeGreaterThan(50124999218760n)
    const position = () =>
      node.readContract({ address, abi, functionName: 'position', args: [2n, owner] })
    expect((await position()).yes).toBe(100n)
    await page.reload()
    await expect(page.locator('.et-small-positions')).toContainText('100')
    await page.locator('.ax-selector').getByText('卖出', { exact: true }).click()
    await page.locator('#ax-qty').fill('60')
    await button.click()
    await expect(review(page)).toContainText('最低收回')
    controls.action = 'sell'
    await confirm(page)
    await verified(page)
    expect((await position()).yes).toBe(40n)
    expect(sent[1].value).toBe(0n)
    await page.locator('.ax-menu a').last().click()
    await expect(page.locator('.et-record')).toHaveCount(2)
    const row = page.locator('.et-position').filter({ hasText: '24 小时成交额' })
    await expect(row).toContainText('等待结算')
    await page.screenshot({ path: info.outputPath('portfolio.png'), fullPage: true })
    await fits(page)
    for (const [action, label] of [
      ['settleRound', '结算本轮'],
      ['claim', '领取结算款'],
      ['claimLiquidity', '取回流动性'],
    ] as const) {
      controls.action = action
      await row.getByRole('button', { name: new RegExp(label) }).click()
      await confirm(page)
      await verified(page)
    }
    expect(
      (await node.readContract({ address, abi, functionName: 'position', args: [1n, owner] })).payout,
    ).toBe(2500n * UNIT)
    await row.locator('summary').click()
    await row.getByRole('button', { name: /0.01 ETH/ }).click()
    controls.action = 'openRound'
    await expect(review(page)).toContainText('0.01 ETH')
    await confirm(page)
    await verified(page)
    await expect(row).toContainText('#4')
    await page.locator('.et-filter input').fill('1')
    await page.locator('.et-filter button').first().click()
    await expect(row).toContainText('已领取')
    expect(sent.map((x) => x.action)).toEqual([
      'buy',
      'sell',
      'settleRound',
      'claim',
      'claimLiquidity',
      'openRound',
    ])
    expect(controls.calls).toBe(6)
    // Both attempts at the HTTP transport fail. Only the independent RPC
    // read can restart. The wallet has already signed all six transactions.
    controls.transientReceiptFailures = 2
    await page.locator('.et-record').last().getByRole('link').click()
    await expect(page.locator('.et-found')).toContainText(sent[0].hash)
    await expect(page.locator('.et-found')).toContainText('差额退回')
    expect(controls.transientReceiptFailures).toBe(0)
    expect(controls.calls).toBe(6)
    expect(sent).toHaveLength(6)
    await fits(page)
  })
})
test('wrong chain or calldata, insufficient shares, rejection and an uncertain response never lead to blind retries', async ({
  page,
}) => {
  test.setTimeout(80000)
  await fixture(page, async ({ controls, sent }) => {
    const button = page.locator('.et-actions button')
    const dialog = review(page)
    for (const mode of ['network', 'calldata'] as const) {
      controls.fault = mode
      await button.click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      await expect(dialog.locator('.et-send')).toHaveCount(0)
      await close(page)
    }
    controls.fault = undefined
    await page.locator('.ax-selector').getByText('卖出', { exact: true }).click()
    await button.click()
    await expect(dialog.getByRole('alert')).toContainText('可售份额不足')
    await close(page)
    expect(controls.calls).toBe(0)
    await page.locator('.ax-selector').getByText('买入', { exact: true }).click()
    controls.action = 'buy'
    controls.fault = 'reject'
    await button.click()
    await confirm(page)
    await expect(dialog.getByRole('alert')).toContainText('取消交易')
    await close(page)
    controls.fault = 'missingHash'
    await button.click()
    await confirm(page)
    await expect(dialog.getByRole('alert')).toContainText('尚未核实')
    await close(page)
    expect(sent).toHaveLength(1)
    await page.reload()
    await expect(button).toContainText('核对订单')
    await button.click()
    await expect(dialog.getByRole('alert')).toContainText('尚未核实')
    expect(controls.calls).toBe(2)
    await dialog.locator('a[href*="portfolio"]').click()
    await page.locator('.et-pending input[type=text]').fill(sent[0].hash)
    await page.locator('.et-pending').getByText('核验此笔', { exact: true }).click()
    await expect(page.locator('.et-record').first()).toContainText('已核验')
    expect(sent).toHaveLength(1)
  })
})
test('a hidden wallet prompt remains interlocked, and an account change invalidates the review', async ({
  page,
}) => {
  await fixture(page, async ({ controls, wallet, sent }) => {
    let release: () => void = () => {}
    controls.action = 'buy'
    controls.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const button = page.locator('.et-actions button')
    await button.click()
    await confirm(page)
    await review(page).getByText('隐藏窗口').click()
    await button.click()
    await expect(review(page).getByRole('alert')).toContainText('尚未核实')
    await close(page)
    expect(controls.calls).toBe(1)
    release()
    await expect.poll(() => sent.length).toBe(1)
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(localStorage).some(
            (key) =>
              key.startsWith('predictx:eth:') &&
              JSON.parse(localStorage.getItem(key)!)[0]?.status === 'pending',
          ),
        ),
      )
      .toBe(true)
    await page.locator('.ax-menu a').last().click()
    await page.locator('.et-pending').getByText('核验此笔').click()
    await expect(page.locator('.et-record').first()).toContainText('已核验')
    await page.locator('.ax-menu a').nth(2).click()
    await expect(button).toContainText('核对订单')
    await button.click()
    await expect(review(page).locator('.et-send')).toBeVisible()
    await wallet.setAccount(1)
    await expect(review(page).locator('.et-send')).toHaveCount(0)
    expect(controls.calls).toBe(1)
  })
})
test('manual reconciliation rejects an older opening with the same sender, calldata and ETH value', async ({
  page,
}) => {
  await fixture(page, async ({ node, controls, firstRound, sent }) => {
    await mined(node, node.writeContract({ abi, address, functionName: 'settleRound', args: [1n] }))
    await page.locator('.ax-menu a').last().click()
    const row = page.locator('.et-position').filter({ hasText: '24 小时成交额' })
    await row.locator('summary').click()
    controls.action = 'openRound'
    controls.fault = 'missingHash'
    await row.getByRole('button', { name: /0.01 ETH/ }).click()
    await confirm(page)
    await expect(review(page).getByRole('alert')).toContainText('尚未核实')
    await close(page)
    const input = page.locator('.et-pending input[type=text]')
    await input.fill(firstRound)
    await page.locator('.et-pending').getByText('核验此笔').click()
    await expect(page.locator('.et-record').first()).toContainText('指令不符')
    await input.fill(sent[0].hash)
    await page.locator('.et-pending').getByText('核验此笔').click()
    await expect(page.locator('.et-record').first()).toContainText('已核验')
    expect(controls.calls).toBe(1)
  })
})
