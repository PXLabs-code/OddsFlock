import assert from 'node:assert/strict'
import { expect, test } from '@playwright/test'
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  isAddressEqual,
  keccak256,
  numberToHex,
  parseAbiParameters,
  stringToHex,
  zeroAddress,
  type Hex,
} from 'viem'
import signed from '../docs/evidence/btc-vibenet.json'
import later from '../docs/evidence/btc-recheck.json'
import { bytecode, oracleBytecode } from '../scripts/v3-bytecode'
import { catalogue } from '../src/v3/catalogue'
import { identity, publicV3 } from '../src/v3/config'
import { abi, oracleAbi } from '../src/v3/contract'
import type { V3Recheck } from '../src/v3/types'
import { loopback } from './wallet-fixture'

// Only the archived BTC proof and its historical comparison are real. The
// block, tx and logs are synthetic and never sent to a node or wallet.
const { address, oracle, signer, chainId, oracleHash } = publicV3
const hash = keccak256(stringToHex('offline BTC settlement'))
const block = { time: later.checkedAt, height: '3719000', hash: keccak256(hash) }
const proof = signed.proof as Hex
const proofHash = keccak256(proof)
const price = BigInt(signed.priceE8)
const observedAt = BigInt(signed.candleEndsAt)
const reserve = 10_000_000_000n
const market = {
  asset: stringToHex('BTC', { size: 32 }),
  target: BigInt(catalogue[0].targetE8),
  closesAt: BigInt(signed.closesAt),
  yesBps: 5000n,
  yesReserve: reserve,
  noReserve: reserve,
  collateral: 0n,
  volume: 0n,
  result: 1n,
  sourceMarketId: 1n,
  price,
  observedAt,
  proofHash,
}
const inclusion = {
  blockNumber: numberToHex(BigInt(block.height)),
  blockHash: block.hash,
  transactionIndex: '0x0',
}
const tx = {
  ...inclusion,
  to: address,
  from: '0x1111111111111111111111111111111111111111',
  chainId: numberToHex(chainId),
  gas: '0x40000',
  value: '0x0',
  hash,
  input: encodeFunctionData({ abi, functionName: 'settle', args: [1n, proof] }),
}
const log = { ...inclusion, address, transactionHash: hash, removed: false }
const receipt = {
  ...inclusion,
  from: tx.from,
  to: address,
  transactionHash: hash,
  status: '0x1',
  gasUsed: '0x20000',
  effectiveGasPrice: '0x1',
  logs: [
    {
      ...log,
      logIndex: '0x0',
      topics: encodeEventTopics({ abi, eventName: 'Transfer', args: { from: address, to: zeroAddress } }),
      data: encodeAbiParameters(parseAbiParameters('uint256'), [reserve]),
    },
    {
      ...log,
      logIndex: '0x1',
      topics: encodeEventTopics({ abi, eventName: 'Resolved', args: { id: 1n } }),
      data: encodeAbiParameters(parseAbiParameters('uint256,uint256,uint256,bytes32,uint256,uint256'), [
        1n,
        price,
        observedAt,
        proofHash,
        1n,
        reserve,
      ]),
    },
  ],
}

function runtime(init: Hex, expected: Hex) {
  // solc places INVALID between this constructor and its runtime.
  const code: Hex = ('0x' + init.slice(init.indexOf('fe60') + 2)) as Hex
  assert.equal(keccak256(code), expected)
  return code
}
function rpc({ method, params = [] }: { method: string; params?: unknown[] }) {
  const arg = params[0]
  switch (method) {
    case 'eth_chainId':
      return numberToHex(chainId)
    case 'eth_getBlockByNumber':
      assert(arg === 'latest' || arg === inclusion.blockNumber)
      return {
        number: inclusion.blockNumber,
        hash: block.hash,
        timestamp: numberToHex(block.time),
        transactions: [hash],
      }
    case 'eth_getCode':
      if (isAddressEqual(arg as Hex, oracle)) return runtime(oracleBytecode, oracleHash)
      assert(isAddressEqual(arg as Hex, address))
      return runtime(bytecode, publicV3.runtimeHash)
    case 'eth_getTransactionByHash':
    case 'eth_getTransactionReceipt':
      assert.equal(arg, hash)
      return method === 'eth_getTransactionByHash' ? tx : receipt
    case 'eth_call': {
      const { to, data } = arg as { to: Hex; data: Hex }
      if (isAddressEqual(to, oracle)) {
        assert.equal(decodeFunctionData({ abi: oracleAbi, data }).functionName, 'signer')
        return encodeFunctionResult({ abi: oracleAbi, functionName: 'signer', result: signer })
      }
      assert(isAddressEqual(to, address))
      const call = decodeFunctionData({ abi, data })
      const { functionName } = call
      switch (functionName) {
        case 'oracle':
          return encodeFunctionResult({ abi, functionName, result: oracle })
        case 'oracleCodeHash':
          return encodeFunctionResult({ abi, functionName, result: oracleHash })
        case 'marketCount':
          return encodeFunctionResult({ abi, functionName, result: BigInt(catalogue.length) })
        case 'market':
          assert.deepEqual(call.args, [1n])
          return encodeFunctionResult({ abi, functionName, result: market })
      }
    }
  }
  throw Error('Unexpected RPC ' + method)
}

const comparison: V3Recheck = {
  ...identity(publicV3),
  block,
  marketId: 1,
  asset: 'BTC',
  targetE8: catalogue[0].targetE8,
  closesAt: signed.closesAt,
  observedAt: signed.candleEndsAt,
  checkedAt: later.checkedAt,
  sourceMarketId: 1,
  proofHash,
  proof,
  status: 'revised',
  priceE8: signed.priceE8,
  recheckedPriceE8: later.priceE8,
  deltaE8: later.deltaE8,
  medianChanged: true,
  result: 'YES',
  recheckedResult: 'YES',
  resultChanged: false,
  sources: signed.sources.map((s, i) => ({
    ...s,
    recheckedPriceE8: later.pricesE8[i],
    deltaE8: String(BigInt(later.pricesE8[i]) - BigInt(s.priceE8)),
    changed: later.pricesE8[i] !== s.priceE8,
  })),
}

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' })
const cases = {
  recover: 'retries once after 10s and shows the verified outcome',
  unavailable: 'stops on a second 503',
  changed: 'cancels a scheduled read when the hash changes',
  invalid: 'never repeats an unverified archive request',
} as const
for (const [scenario, description] of Object.entries(cases)) {
  const recover = scenario === 'recover'
  test('Signed BTC receipt ' + description, async ({ page, baseURL }) => {
    test.skip(!baseURL || !loopback(baseURL), 'Only run against a loopback build')
    const origin = new URL(baseURL!).origin
    const path = '/api/v3/recheck/?marketId=1'
    let requests = 0
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, OPTIONS',
    }
    await page.route('**/*', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.href === publicV3.rpc + '/') {
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
        assert.equal(req.method(), 'POST')
        const input = req.postDataJSON()
        const batch = Array.isArray(input) ? input : [input]
        const replies = batch.map((q) => ({ jsonrpc: '2.0', id: q.id, result: rpc(q) }))
        return route.fulfill({ headers: cors, json: Array.isArray(input) ? replies : replies[0] })
      }
      if (url.origin !== origin) return route.abort()
      if (url.pathname === '/api/wallet/') {
        assert.deepEqual(req.postDataJSON(), { action: 'session' })
        return route.fulfill({ json: { session: null } })
      }
      if (!url.pathname.startsWith('/api/')) {
        // Run against either a loopback server or the local static build without a listener.
        if (process.env.PX_RECHECK_STATIC !== '1') return route.continue()
        if (url.pathname === '/verify/') return route.fulfill({ path: 'out/verify/index.html' })
        if (/^\/_next\/static\/[\w./-]+$/.test(url.pathname) && !url.pathname.includes('..'))
          return route.fulfill({ path: 'out' + url.pathname })
        return route.abort()
      }
      assert.equal(req.method(), 'GET')
      assert.equal(url.pathname + url.search, path)
      requests++
      if (!recover || requests === 1)
        return route.fulfill({
          status: 503,
          headers: { 'Retry-After': '10' },
          json: { error: { code: scenario === 'invalid' ? 'UNVERIFIED_ARCHIVE' : 'SOURCE_UNAVAILABLE' } },
        })
      return route.fulfill({ json: comparison })
    })

    await page.clock.install({ time: new Date(block.time * 1000) })
    await page.goto('/verify/?hash=' + hash)
    const region = page.locator('.vx-revision')
    const button = region.getByRole('button')
    const status = region.getByRole('status')
    await expect(button).toBeVisible({ timeout: 25000 })
    await expect(page.locator('.vx-feed-price')).toHaveCount(3)
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000))
    expect(requests).toBe(0)
    await button.click()
    if (scenario === 'invalid') {
      await expect(status).toContainText('本次未能验证三源')
      await expect(button).toBeEnabled()
      await page.clock.fastForward(21000)
      expect(requests).toBe(1)
      return
    }
    await expect(status).toContainText('稍后自动重试')
    await expect(button).toBeDisabled()
    if (scenario === 'changed') {
      await page.locator('.vx-verify input').fill('')
      await expect(region).toHaveCount(0)
      await page.clock.fastForward(21000)
      await expect(region).toHaveCount(0)
      expect(requests).toBe(1)
      return
    }
    await page.clock.fastForward(9999)
    expect(requests).toBe(1)
    await expect(button).toBeDisabled()
    await page.clock.fastForward(1)
    await expect(status).toContainText(recover ? '胜负一致' : '本次未能验证三源')
    await expect(button).toBeEnabled()
    expect(requests).toBe(2)
    if (recover) await expect(status).toContainText('49,171.82')
    await page.clock.fastForward(21000)
    expect(requests).toBe(2)
    await expect(button).toBeEnabled()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}
