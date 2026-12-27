import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hexToString, zeroAddress } from 'viem'
import { oracleOpen } from './v3-oracle-fixture'
import { terms, deploymentArgs } from '../scripts/v3-series'
import { launchMode } from '../scripts/launch-v3'
import { oracleAssets } from '../src/v3/oracle'
import { handleAgentRequest } from '../src/agents/server'
import { catalogue } from '../src/v3/catalogue'
import { release } from '../src/v3/release'
import { examples } from '../src/v3/examples'
import { publicV3 } from '../src/v3/config'
test('Vibenet publication defaults to read-only, accepts no operator key and takes no arbitrary parameters', () => {
  assert.equal(launchMode([]), undefined)
  const mode = '--publish-vibenet-test-pxusdc'
  const eoa = '0x1111111111111111111111111111111111111111'
  assert.equal(launchMode([mode, eoa]), eoa)
  for (const args of [
    [mode],
    [mode, zeroAddress],
    [mode, '0x' + '01'.repeat(32)],
    ['--mainnet', eoa],
    [mode, eoa, '--network', '1'],
    ['--send'],
  ])
    assert.throws(() => launchMode(args))
})
test('each immutable threshold derives from the same multi-venue reference minute', () => {
  const time = oracleOpen[0].observedAt + 240
  const listing = terms(oracleOpen, time)
  assert.equal(listing.length, 34)
  assert.equal(listing[0].closesAt, listing[1].closesAt)
  assert(listing[0].closesAt >= time + 1700)
  assert(
    BigInt(listing[0].targetE8) < BigInt(oracleOpen[0].priceE8) &&
      BigInt(listing[1].targetE8) > BigInt(oracleOpen[0].priceE8),
  )
  assert.equal(new Set(listing.map((e) => JSON.stringify(e))).size, 34)
  assert(listing.every((m) => m.closesAt > time && m.closesAt % 60 === 0))
  const markets = deploymentArgs(listing)
  for (const name of oracleAssets) {
    const rows = markets.slice(2).filter((m) => hexToString(m.asset, { size: 32 }) === name)
    assert.equal(new Set(rows.map((m) => m.closesAt)).size, 4)
  }
  assert.throws(() => terms(oracleOpen.slice(1), time))
  assert.throws(() => terms(oracleOpen, time + 3600))
  assert.throws(() => terms(oracleOpen, time - 240))
  assert.throws(() => terms(oracleOpen.toReversed(), time))
})
test('V3 routes expose fixed metadata and fail closed before an RPC for malformed inputs', async () => {
  const req = (suffix: string, init?: RequestInit) =>
    handleAgentRequest(new Request('https://oddsflock.example/api/v3/' + suffix, init))
  const root = await (await req('')).json()
  assert.equal(root.version, '3.1.0')
  assert.equal(root.tools.length, 8)
  assert.equal(root.tools.at(-1).name, 'v3_recheck_prices')
  assert.equal(root.chainId, 84538453)
  for (const path of [
    'markets/?asset=BTC&asset=BTC',
    'markets/?marketId=0x01',
    'receipt/?hash=0x',
    'oracle/?url=https://other.invalid',
    'recheck/?marketId=1&url=https://other.invalid',
    'recheck/?marketId=1&marketId=2',
    'history/?asset=BTC&range=bad',
    'markets/?status=open&unexpected=1',
  ]) {
    assert.equal((await req(path)).status, 400, path)
  }
  assert.equal((await req('prepare/')).status, 405)
  assert.equal((await req('history/?asset=ETH&range=1D', { method: 'HEAD' })).status, 405)
  const prepared = await req('prepare/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'faucet', from: '0x' + 'aa'.repeat(20), value: '0x1' }),
  })
  assert.equal(prepared.status, 400)
  assert.equal((await req('abc')).status, 404)
  const manifest = await req('contract/')
  if (!publicV3.block) return assert.equal(manifest.status, 503)
  const info = await manifest.json()
  assert.equal(info.contract, release.address)
  assert.equal(info.oracle, release.oracle)
  assert.equal(info.signer, release.signer)
  assert.equal(info.currency, 'pxUSDC')
  assert(catalogue.length >= 20 && catalogue.length === release.count)
  assert(examples.length >= 3 && examples.every((s) => /^0x[0-9a-f]{64}$/.test(s.hash)))
})
