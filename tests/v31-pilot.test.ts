import { test } from 'node:test'
import assert from 'node:assert/strict'
import { numberToHex } from 'viem'
import { parseResults, reviewed, summarize } from '../scripts/v31-pilot/check'
import { seriesBySlug } from '../src/v31/series/registry'

const series = 'btc-hour-a'
const pin = seriesBySlug(series)!
const m = pin.catalogue[2]
const blockTime = m.closesAt - 4000
const quote = {
  ...m,
  series,
  contract: pin.net.address,
  marketId: 3,
  action: 'buy',
  side: 'YES',
  shares: 1,
  amountMicro: '500138',
  beforeYesBps: 5001,
  deadline: blockTime + 90,
  blockTime,
  blockHeight: String(pin.net.block + 5n),
  blockHash: numberToHex(2026, { size: 32 }),
}
const base = { schema: 'oddsflock.first-quote.v1', sdkSha256: reviewed, chainId: 84538453, testnet: true }
const success = {
  ...base,
  stage: 'complete',
  elapsedMs: 1220,
  firstQuoteMs: 1220,
  quoted: true,
  under300s: true,
  ok: true,
  error: null,
  market: quote,
}
const late = {
  ...success,
  elapsedMs: 300000,
  firstQuoteMs: 300000,
  ok: false,
  under300s: false,
  error: 'TARGET_MISSED',
}
const failure = {
  ...base,
  stage: 'quote',
  elapsedMs: 1230,
  firstQuoteMs: null,
  quoted: false,
  under300s: false,
  ok: false,
  error: 'HTTP_ERROR',
  market: null,
}

test('first-quote pilot keeps misses, separates timing from team attribution and never sends reports', (t) => {
  const send = t.mock.method(globalThis, 'fetch', () => {
    throw Error()
  })
  const data = [success, late, failure].map((r) => JSON.stringify(r)).join('\r\n') + '\r\n'
  assert.deepEqual(summarize(parseResults(data)), {
    sdkSha256: reviewed,
    reports: 3,
    quoted: 2,
    under300s: 1,
    failed: 1,
    firstQuoteP50Ms: 1220,
    firstQuoteP95Ms: 300000,
    failedByStage: { quote: 1 },
    independentTeams: null,
    timingVerified: false,
  })
  const empty = summarize(parseResults(JSON.stringify(failure)))
  assert.equal(empty.firstQuoteP95Ms, null)
  assert.equal(empty.quoted, 0)
  assert.equal(send.mock.callCount(), 0)
})

test('pilot input rejects private metadata, unknown releases, duplicates and altered terms', () => {
  const line = JSON.stringify(success)
  for (const malformed of [
    '',
    line + '\n' + line,
    line.replace('"ok":', '"ok":true,"ok":'),
    ' '.repeat(5000) + line,
    JSON.stringify({ ...success, note: 'not requested' }),
    JSON.stringify({ ...success, sdkSha256: '0'.repeat(64) }),
    JSON.stringify({ ...success, testnet: false }),
    JSON.stringify({ ...success, elapsedMs: 300000 }),
    JSON.stringify({ ...late, ok: true, under300s: true }),
    JSON.stringify({ ...failure, error: 'UNTRUSTED' }),
    JSON.stringify({ ...failure, market: quote }),
  ])
    assert.throws(() => parseResults(malformed))
  for (const patch of [
    { wallet: 'placeholder' },
    { series: 'unlisted' },
    { targetE8: '1' },
    { action: 'sell' },
    { side: 'NO' },
    { shares: 2 },
    { amountMicro: '0' },
    { amountMicro: '1000001' },
    { marketId: 2 },
    { beforeYesBps: '5000' },
    { blockTime: quote.deadline },
    { blockHeight: '1' },
  ])
    assert.throws(() => parseResults(JSON.stringify({ ...success, market: { ...quote, ...patch } })))
})
