import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { keccak256, type Hex, type Address } from 'viem'
import { checkOracle } from '../scripts/v3-oracle-check'
import { localDatabase } from '../src/web3/auth/local'
import { evidence } from '../src/v3/evidence'
import type { V3Reader } from '../src/v3/reader'
import type { V3Market } from '../src/v3/types'
import {
  fetchObservation,
  fetchReporterObservation,
  observedAt,
  oracleAssets,
  oracleFinalityDelay,
  reporterDelay,
  parseObservation,
  sourceUrls,
  verifyProof,
  type OracleAsset,
  type OracleDomain,
} from '../src/v3/oracle'
import { signObservation } from '../src/v3/oracle-sign'
import { btcCandles as candles, oracleClose, oracleOpen } from './v3-oracle-fixture'

const btc = oracleClose[0]
const stamp = btc.closesAt
const urls = sourceUrls('BTC', stamp)
const wideUrl =
  'https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=1798341840&end=1798342020'

const transport =
  (sample = candles()): typeof fetch =>
  async (url, init) => {
    const index = url === wideUrl ? 0 : urls.indexOf(String(url))
    assert(index >= 0)
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'manual')
    assert.equal(init?.cache, 'no-store')
    assert.equal(init?.signal?.aborted, false)
    assert.deepEqual(init?.headers, {
      accept: 'application/json',
      'user-agent': 'OddsFlock/3.0 (public test market data)',
    })
    return Response.json([sample.coinbase, sample.bitstamp, sample.crypto][index])
  }
function fixedClock(t: TestContext, shift = 0) {
  t.mock.method(Date, 'now', () => (btc.observedAt + oracleFinalityDelay) * 1000 + shift)
}

test('First complete minute starts exactly on or after the fixed close in UTC', () => {
  assert.equal(observedAt(stamp), stamp + 60)
  assert.equal(observedAt(stamp - 59), stamp + 60)
  assert.equal(observedAt(stamp + 1), stamp + 120)
  assert.equal(observedAt(stamp + 60), stamp + 120)
  assert.throws(() => observedAt(0))
  assert.throws(() => observedAt(1.25))
  assert.throws(() => observedAt(Number.MAX_SAFE_INTEGER))
  assert.throws(() => sourceUrls('btc' as OracleAsset, stamp))
  assert.deepEqual(urls, [
    'https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&start=1798341900&end=1798341960',
    'https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=60&limit=2&start=1798341900&end=1798341960&exclude_current_candle=true',
    'https://api.crypto.com/exchange/v1/public/get-candlestick?instrument_name=BTC_USD&timeframe=1m&start_ts=1798341900000&end_ts=1798341960000',
  ])
})

test('No quote request before the finality delay. First eligible millisecond succeeds', async (t) => {
  fixedClock(t, -1)
  let calls = 0
  await assert.rejects(
    fetchObservation('BTC', stamp, async () => {
      calls++
      throw new Error('early')
    }),
    /ORACLE_NOT_READY/,
  )
  assert.equal(calls, 0)
  t.mock.restoreAll()
  fixedClock(t)
  const result = await fetchObservation('BTC', stamp, transport())
  assert.deepEqual(result, btc)
})

test('A missing, duplicate or wrong pair, interval, unit or timestamp stops the entire observation', async (t) => {
  fixedClock(t)
  const cases: Array<(sample: ReturnType<typeof candles>) => void> = [
    ({ coinbase }) => {
      coinbase.pop()
    },
    ({ coinbase }) => {
      coinbase.push(coinbase[1])
    },
    ({ coinbase }) => {
      coinbase[1][4] = 0
    },
    ({ coinbase }) => {
      coinbase[1][4] = 49195.123456789
    },
    ({ bitstamp }) => {
      bitstamp.data.pair = 'ETH/USD'
    },
    ({ bitstamp }) => {
      bitstamp.data.ohlc.shift()
    },
    ({ bitstamp }) => {
      bitstamp.data.ohlc[0].close = '49195.404e2'
    },
    ({ bitstamp }) => {
      bitstamp.data.ohlc[0].high = '49190.11'
    },
    ({ crypto }) => {
      crypto.code = 1
    },
    ({ crypto }) => {
      crypto.result.instrument_name = 'BTC_USDT'
    },
    ({ crypto }) => {
      crypto.result.data[0].t = stamp
    },
    ({ crypto }) => {
      crypto.result.interval = '5m'
    },
    ({ crypto }) => {
      crypto.result.data[0].h = crypto.result.data[0].c = '51000.0'
    },
  ]
  for (const modify of cases) {
    const sample = candles()
    modify(sample)
    await assert.rejects(fetchObservation('BTC', stamp, transport(sample)), /ORACLE_UNAVAILABLE/)
  }
})

test('Responses are bounded, status checked and upstream diagnostics never forwarded', async (t) => {
  fixedClock(t)
  for (const bad of [
    () => Response.redirect('https://invalid.test/redirect', 302),
    () => new Response('unrelated gateway diagnostic', { status: 503 }),
    () => new Response('x'.repeat(33000)),
    () => new Response('[]', { headers: { 'content-length': '33000' } }),
    () => new Response(new Uint8Array([0xff])),
    () => {
      throw new Error('unrelated internal diagnostic')
    },
  ]) {
    const request: typeof fetch = async (url, init) => (url === urls[0] ? bad() : transport()(url, init))
    await assert.rejects(fetchObservation('BTC', stamp, request), { message: 'ORACLE_UNAVAILABLE' })
  }
})

test('Integer median checks include the exact 1% boundary without floating-point rounding', () => {
  for (const pricesE8 of [
    ['100', '101', '100'],
    ['101', '100', '100'],
    ['100', '100', '101'],
  ]) {
    assert.deepEqual(parseObservation({ ...btc, pricesE8, priceE8: '100' }).pricesE8, pricesE8)
  }
  for (const bad of [
    { ...btc, pricesE8: ['100', '100', '102'], priceE8: '100' },
    { ...btc, pricesE8: ['100', '100', '0'], priceE8: '100' },
    { ...btc, pricesE8: ['100', '100', '0100'], priceE8: '100' },
    { ...btc, pricesE8: ['100', '100'], priceE8: '100' },
    { ...btc, priceE8: btc.pricesE8[0] },
    { ...btc, observedAt: stamp + 61 },
    { ...btc, asset: 'ETH-USD' },
  ])
    assert.throws(() => parseObservation(bad))
})

const randomAddress = (): Address => privateKeyToAccount(generatePrivateKey()).address
test('The pinned EIP-712 reporter binds all venues, market time, asset, chain and oracle', async () => {
  const key = generatePrivateKey()
  const domain: OracleDomain = {
    chainId: 31337,
    oracle: randomAddress(),
    signer: privateKeyToAccount(key).address,
  }
  const proof = await signObservation(domain, btc, key)
  assert.equal(proof.length, 386)
  assert.deepEqual(await verifyProof(domain, 'BTC', stamp, proof), btc)
  await assert.rejects(signObservation(domain, btc, generatePrivateKey()), /ORACLE_SIGNER_MISMATCH/)
  await assert.rejects(signObservation(domain, btc, '0x11'), { message: 'ORACLE_SIGNER_MISMATCH' })
  for (const change of [
    { chainId: 84538453 },
    { chainId: 1 },
    { oracle: randomAddress() },
    { signer: randomAddress() },
  ]) {
    await assert.rejects(verifyProof({ ...domain, ...change }, 'BTC', stamp, proof))
  }
  await assert.rejects(verifyProof(domain, 'ETH', stamp, proof))
  await assert.rejects(verifyProof(domain, 'BTC', stamp - 1, proof))
  await assert.rejects(verifyProof(domain, 'BTC', stamp, (proof + '00') as Hex))
  await assert.rejects(verifyProof(domain, 'BTC', stamp, (proof.slice(0, -2) + '00') as Hex))
  // A change to one component must be rejected even if it leaves the median unchanged.
  const offset = 65
  const changed = (proof.slice(0, offset) +
    (proof[offset] === '0' ? '1' : '0') +
    proof.slice(offset + 1)) as Hex
  await assert.rejects(verifyProof(domain, 'BTC', stamp, changed))
})

test('Captured opening and settlement candles cover each USD instrument and remain reproducible', async () => {
  const key = generatePrivateKey()
  const domain: OracleDomain = {
    chainId: 84538453,
    oracle: randomAddress(),
    signer: privateKeyToAccount(key).address,
  }
  for (const records of [oracleOpen, oracleClose]) {
    assert.deepEqual(
      records.map((x) => x.asset),
      oracleAssets,
    )
    for (const record of records) {
      assert.equal(record.closesAt, records[0].closesAt)
      const proof = await signObservation(domain, record, key)
      assert.deepEqual(await verifyProof(domain, record.asset, record.closesAt, proof), record)
    }
  }
})
// An in-memory SQLite adapter executes the D1 migration and production archive queries.
// Only chain reads and HTTPS responses are replaced, never the SQL or signature checks.
async function evidenceFixture(t: TestContext) {
  const ready = btc.observedAt + reporterDelay
  const clock = t.mock.method(Date, 'now', () => ready * 1000)
  const db = localDatabase()
  await db.batch([db.prepare(readFileSync('drizzle/0001_observations.sql', 'utf8'))])
  const attestationKey = generatePrivateKey()
  const net: OracleDomain = {
    chainId: 84538453,
    oracle: randomAddress(),
    signer: privateKeyToAccount(attestationKey).address,
  }
  const options = { db, attestationKey }
  const reader = (patch: Partial<V3Market> = {}, time = ready) =>
    ({
      net,
      header: { block: { time } },
      market: async (marketId: number) => ({
        marketId,
        asset: 'BTC',
        closesAt: stamp,
        candleEndsAt: btc.observedAt,
        submitBefore: stamp + 86400,
        sourceMarketId: 0,
        result: null,
        ...patch,
      }),
    }) as unknown as V3Reader
  const rows = async () =>
    (
      await db
        .prepare('SELECT observation, proof FROM v3_observations')
        .all<{ observation: string; proof: Hex | null }>()
    ).results
  return { db, rows, options, net, ready, reader, clock }
}

test('Public issuance waits ten minutes on both clocks. Locked and loopback prices keep 30 seconds', async (t) => {
  const { options, net, ready, reader, rows, clock } = await evidenceFixture(t)
  assert.equal(reporterDelay, 600)
  assert.equal(oracleFinalityDelay, 30)
  const first = btc.observedAt + oracleFinalityDelay
  const request = t.mock.method(globalThis, 'fetch', transport())
  assert.equal((await evidence(reader({}, ready - 1), 1, options)).state, 'waiting')
  clock.mock.mockImplementation(() => ready * 1000 - 1)
  assert.equal((await evidence(reader(), 1, options)).state, 'waiting')
  await assert.rejects(fetchReporterObservation('BTC', stamp), /ORACLE_NOT_READY/)
  assert.equal((await rows()).length, 0)
  const lock = { sourceMarketId: 1, priceE8: btc.priceE8, proofHash: keccak256('0x01') }
  assert.equal((await evidence(reader(lock, first - 1), 2, options)).state, 'waiting')
  assert.equal((await evidence(reader(lock, first), 2, options)).state, 'shared')
  assert.equal((await evidence(reader({ ...lock, result: 'YES' }, first), 1, options)).state, 'resolved')
  const local = { ...net, chainId: 31337 }
  const fixture = Object.assign(reader({}, first), { net: local })
  const proof = await signObservation(local, btc, options.attestationKey)
  const synthetic = await evidence(fixture, 1, { fixtureProof: async () => proof })
  assert.equal(synthetic.state, 'ready')
  assert.equal(synthetic.proof, proof)
  assert.equal(request.mock.callCount(), 0)
  clock.mock.mockImplementation(() => ready * 1000)
  assert.equal((await evidence(reader(), 1, options)).state, 'ready')
  assert.deepEqual(
    request.mock.calls.map((call) => call.arguments[0]),
    [...urls, wideUrl],
  )
})

test('A revised, missing or ambiguous wide-window close prevents even the first archive write', async (t) => {
  const { rows, reader, options } = await evidenceFixture(t)
  const [neighbor, target] = candles().coinbase
  const revised = [...target]
  revised[4] = 49195.40000001 // one E8 unit, even though the median is unchanged
  const request = t.mock.method(globalThis, 'fetch', transport())
  for (const reply of [
    () => Response.json([neighbor, revised]),
    () => Response.json([neighbor]),
    () => Response.json([target, neighbor, target]),
    () => Response.redirect('https://invalid.test/', 302),
    () => new Response(null, { status: 503 }),
  ]) {
    request.mock.mockImplementation(async (url, init) =>
      url === wideUrl ? reply() : transport()(url, init),
    )
    const result = await evidence(reader(), 1, options)
    assert.equal(result.state, 'unavailable')
    assert.equal(result.proof, undefined)
    assert.equal((await rows()).length, 0)
  }
  request.mock.mockImplementation(async (url, init) =>
    url === wideUrl ? Response.json([target, neighbor]) : transport()(url, init),
  )
  assert.equal((await evidence(reader(), 1, options)).state, 'ready')
  assert.equal((await rows()).length, 1)
})

test('Competing market IDs archive exactly one candle and signature before publishing', async (t) => {
  const { db, rows, options, net, reader } = await evidenceFixture(t)
  const revised = candles()
  revised.bitstamp.data.ohlc[0].close = '49196.66'
  let calls = 0
  const request: typeof fetch = (url, init) => {
    const sample = calls++ < 4 ? candles() : revised
    return transport(sample)(url, init)
  }
  t.mock.method(globalThis, 'fetch', request)
  const responses = await Promise.all([1, 2].map((id) => evidence(reader(), id, options)))
  assert.equal(calls, 8)
  const archived = await rows()
  assert.equal(archived.length, 1)
  const { proof, observation } = archived[0]
  assert(proof)
  const winning = await verifyProof(net, 'BTC', stamp, proof)
  assert.deepEqual(JSON.parse(observation), winning)
  assert([btc.priceE8, '4919666000000'].includes(winning.priceE8))
  assert(responses.some((candidate) => candidate.state === 'ready'))
  for (const [i, initial] of responses.entries()) {
    // A request whose Bitstamp close differs must not sign an unfinished
    // competing row. Once the winner finishes, a read-only retry converges.
    if (initial.state === 'unavailable') {
      assert.notEqual(i === 0 ? btc.pricesE8[1] : '4919666000000', winning.pricesE8[1])
      assert.equal(initial.proof, undefined)
      assert.equal(initial.priceE8, undefined)
    }
    const candidate = initial.state === 'unavailable' ? await evidence(reader(), i + 1, { db }) : initial
    assert.equal(candidate.state, 'ready')
    assert.equal(candidate.proof, proof)
    assert.equal(candidate.priceE8, winning.priceE8)
    assert.equal(candidate.proofHash, keccak256(proof))
    assert.deepEqual(
      candidate.sources.map((s) => s.priceE8),
      winning.pricesE8,
    )
  }
  const lock = { sourceMarketId: 1, priceE8: winning.priceE8, proofHash: keccak256(proof) }
  const shared = await evidence(reader(lock, stamp + 86400), 2, options)
  assert.equal(shared.state, 'shared')
  assert.equal(shared.proof, '0x')
  assert.equal(shared.proofHash, lock.proofHash)
  const closed = await evidence(reader({ ...lock, result: 'YES' }), 1, { db })
  assert.equal(closed.state, 'resolved')
  assert.equal(closed.proof, proof)
  assert.deepEqual(
    closed.sources.map((s) => s.priceE8),
    winning.pricesE8,
  )
  assert.equal(calls, 8)
})

test('Missing or damaged archives cannot replace a price already locked on chain', async (t) => {
  const { db, options, rows, reader, net } = await evidenceFixture(t)
  const request = t.mock.method(globalThis, 'fetch', transport())
  const proof = await signObservation(net, btc, options.attestationKey)
  const lock = { sourceMarketId: 1, priceE8: btc.priceE8, proofHash: keccak256(proof) }
  const resolved = reader({ ...lock, result: 'NO' })
  const checkFallback = async () => {
    const archived = await evidence(resolved, 1, options)
    assert.equal(archived.state, 'resolved')
    assert.equal(archived.proofHash, lock.proofHash)
    assert.equal(archived.priceE8, lock.priceE8)
    assert.equal(archived.proof, undefined)
    assert(archived.sources.every((s) => s.priceE8 === undefined))
    const same = await evidence(reader(lock), 2, options)
    assert.equal(same.state, 'shared')
    assert.equal(same.proof, '0x')
    assert.equal(same.proofHash, lock.proofHash)
  }
  await checkFallback()
  assert.equal((await rows()).length, 0)
  assert.equal(request.mock.callCount(), 0)
  await db.batch([
    db
      .prepare(
        'INSERT INTO v3_observations(chain_id,oracle,asset,closes_at,observation,recorded_at) VALUES (?,?,?,?,?,?)',
      )
      .bind(net.chainId, net.oracle.toLowerCase(), 'BTC', stamp, JSON.stringify(btc), stamp + 90),
  ])
  await checkFallback()
  assert.equal((await rows())[0].proof, null)
  const other = await signObservation(net, oracleClose[1], options.attestationKey)
  await db.batch([db.prepare('UPDATE v3_observations SET proof=?').bind(other)])
  await checkFallback()
  assert.equal((await rows())[0].proof, other)
  assert.equal((await evidence(reader(), 2, options)).state, 'unavailable')
  await db.batch([
    db.prepare('UPDATE v3_observations SET proof=NULL, observation=?').bind('{"invalid":true}'),
  ])
  assert.equal((await evidence(reader(), 2, options)).state, 'unavailable')
  await checkFallback()
  assert.equal(request.mock.callCount(), 0)
})

test('Only an eligible window with three available sources can create a signed archive', async (t) => {
  const { options, rows, ready, reader } = await evidenceFixture(t)
  const broken: typeof fetch = async (url, init) =>
    url === urls[1] ? new Response('venue unavailable', { status: 503 }) : transport()(url, init)
  const request = t.mock.method(globalThis, 'fetch', broken)
  for (const [time, state] of [
    [stamp - 1, 'scheduled'],
    [stamp, 'waiting'],
    [ready - 1, 'waiting'],
    [stamp + 86400, 'voidable'],
  ] as const) {
    const result = await evidence(reader({}, time), 1, options)
    assert.equal(result.state, state)
    assert.equal(result.proof, undefined)
  }
  assert.equal((await evidence(reader({ result: 'VOID' }, stamp + 86400), 1, options)).state, 'void')
  assert.equal((await evidence(reader(), 1, {})).state, 'unavailable')
  assert.equal(request.mock.callCount(), 0)
  const noPrice = await evidence(reader(), 1, options)
  assert.equal(noPrice.state, 'unavailable')
  assert.equal(noPrice.proof, undefined)
  assert.equal(request.mock.callCount(), 4)
  assert.equal((await rows()).length, 0)
  request.mock.mockImplementation(transport())
  const recovered = await evidence(reader(), 1, options)
  assert.equal(recovered.state, 'ready')
  assert.equal((await rows())[0].proof, recovered.proof)
  assert.equal(request.mock.callCount(), 8)
})

test('Read-only CLI accepts only supported assets and exact argument forms', async (t) => {
  fixedClock(t)
  const request = t.mock.method(globalThis, 'fetch', transport())
  for (const args of [
    ['--asset', 'BTC-USD', String(stamp)],
    ['--asset', 'BTC', String(stamp * 1000)],
    ['--asset', 'BTC', String(stamp), '--rpc', 'https://invalid.test'],
    ['--transaction', '0x1234'],
    ['--fixtures', '--extra'],
    ['--rpc', 'https://invalid.test'],
  ])
    await assert.rejects(checkOracle(args), /Use --fixtures/)
  assert.equal(request.mock.callCount(), 0)
  const checked = await checkOracle(['--asset', 'BTC', String(stamp)])
  assert('priceE8' in checked && checked.priceE8 === btc.priceE8)
  assert.equal(request.mock.callCount(), 3)
})

test('Interrupted first signatures resume only for the original, validated prices', async (t) => {
  const { db, net, reader, rows, options } = await evidenceFixture(t)
  const request = t.mock.method(globalThis, 'fetch', transport())
  await db.batch([
    db
      .prepare(
        'INSERT INTO v3_observations(chain_id,oracle,asset,closes_at,observation,recorded_at) VALUES (?,?,?,?,?,?)',
      )
      .bind(net.chainId, net.oracle.toLowerCase(), 'BTC', stamp, JSON.stringify(btc), stamp + 90),
  ])
  assert.equal((await evidence(reader(), 1, { db })).state, 'unavailable')
  assert.equal(request.mock.callCount(), 0)
  assert.equal(
    (await evidence(reader(), 1, { db, attestationKey: generatePrivateKey() })).state,
    'unavailable',
  )
  assert.equal((await rows())[0].proof, null)
  const coinbase = candles(),
    bitstamp = candles(),
    crypto = candles()
  coinbase.coinbase[1][4] = 49195.41
  bitstamp.bitstamp.data.ohlc[0].close = '49196.66'
  crypto.crypto.result.data[0].c = '49204.76'
  for (const revised of [coinbase, bitstamp, crypto]) {
    request.mock.mockImplementation(transport(revised))
    const caseStart = request.mock.callCount()
    const report = await evidence(reader(), 1, options)
    assert.equal(report.state, 'unavailable')
    assert.equal(report.proof, undefined)
    assert.equal(request.mock.callCount(), caseStart + 4)
    const stored = await rows()
    assert.equal(stored.length, 1)
    assert.equal(stored[0].observation, JSON.stringify(btc))
    assert.equal(stored[0].proof, null)
  }
  request.mock.mockImplementation(transport())
  const signed = await evidence(reader(), 1, options)
  assert.equal(signed.state, 'ready')
  assert(signed.proof)
  assert.deepEqual(await verifyProof(net, 'BTC', stamp, signed.proof), btc)
  const count = request.mock.callCount()
  request.mock.mockImplementation(async () => {
    throw Error('A completed signature must not cause another candle fetch')
  })
  assert.equal((await evidence(reader(), 2, { db })).proof, signed.proof)
  const changed = { ...btc, pricesE8: ['4919541000000', ...btc.pricesE8.slice(1)] }
  assert.equal(parseObservation(changed).priceE8, btc.priceE8)
  await db.batch([db.prepare('UPDATE v3_observations SET observation=?').bind(JSON.stringify(changed))])
  const response = await evidence(reader(), 1, options)
  assert.equal(response.state, 'unavailable')
  assert.equal(response.proof, undefined)
  assert.equal((await rows())[0].proof, signed.proof)
  assert.equal(request.mock.callCount(), count)
})
