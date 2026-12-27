import { test } from 'node:test'
import assert from 'node:assert/strict'
import { numberToHex, zeroHash } from 'viem'
import { seriesBySlug } from '../../src/v31/series/registry'
import { verifiedSnapshot, evidencePath } from '../../src/v31/verified'
import {
  assertAdvance,
  build,
  dedupe,
  encode,
  parseArgs,
  requireComplete,
} from '../../scripts/v31-index/build'
import { baseScope, marketRow, project, scope, type Receipt } from '../../scripts/v31-index/project'

const digest = (n: number) => numberToHex(n, { size: 32 })
function sample(): Receipt[] {
  const rows: Receipt[] = []
  const claims = new Map<string, number>()
  for (const [series, start, end] of baseScope) {
    const entry = seriesBySlug(series)!
    for (let marketId = start; marketId <= end; marketId++) {
      const row = entry.catalogue[marketId - 1]
      const sourceMarketId =
        1 + entry.catalogue.findIndex((m) => m.asset === row.asset && m.closesAt === row.closesAt)
      const key = row.asset + '@' + row.closesAt
      if (!claims.has(key)) claims.set(key, claims.size + 1)
      const priceE8 =
        row.asset === 'BTC' ? '5000000000000' : row.asset === 'ETH' ? '160000000000' : '100000000'
      const offset = marketId - sourceMarketId
      rows.push({
        series,
        marketId,
        contract: entry.net.address,
        hash: digest(1000 + rows.length),
        block: String(entry.net.block + 100n + BigInt(rows.length)),
        time: row.closesAt + 665 + offset,
        sourceMarketId,
        proofHash: digest(claims.get(key)!),
        priceE8,
        result: BigInt(priceE8) >= BigInt(row.targetE8) ? 'YES' : 'NO',
      })
    }
  }
  return rows
}

test('empty static view has an explicit UTC horizon, never infers success and has the same bytes on replay', async () => {
  const empty = await build(parseArgs(['--empty', '--expected', '112']), () => {})
  assert.equal(evidencePath, '/evidence/v31.json')
  assert.equal(empty.asOf, null)
  assert.deepEqual(empty.totals, {
    expected: 112,
    confirmed: 0,
    first: 0,
    shared: 0,
    voided: 0,
    failed: 0,
    unobserved: 112,
  })
  assert.equal(empty.series.length, 7)
  assert(
    empty.series
      .flatMap((s) => s.markets)
      .every(
        (row) =>
          row.status === 'unobserved' &&
          row.hash === null &&
          row.result === null &&
          row.priceE8 === null &&
          row.proofHash === null &&
          row.confirmedAt === null &&
          row.delaySeconds === null,
      ),
  )
  assert.equal(empty.series[0].markets[0].eligibleAt, 1798434660)
  assert.equal(empty.series[1].markets[0].eligibleAt, 1798366260)
  assert.equal(encode(empty), encode(project([], [])))
  assertAdvance(empty, verifiedSnapshot)
  assert.equal(
    scope(true).reduce((sum, [, start, end]) => sum + end - start + 1, 0),
    122,
  )
  assert.deepEqual(scope(true).slice(-2), [
    ['btc-hour-20261227-20', 1, 5],
    ['eth-hour-20261227-20', 1, 5],
  ])
})

test('verified receipt projection counts one first price per contract and is independent of input order', () => {
  const rows = sample()
  const result = project(rows, [])
  assert.deepEqual(result.totals, {
    expected: 112,
    confirmed: 112,
    first: 32,
    shared: 80,
    voided: 0,
    failed: 0,
    unobserved: 0,
  })
  assert.equal(result.asOf, Math.max(...rows.map((r) => r.time)))
  assert.equal(encode(result), encode(project([...rows].reverse(), [])))
  assert.equal(result.series[1].markets[4].delaySeconds, 9)
  assert.equal(result.series[1].markets[4].sourceMarketId, 1)
  assert.equal(result.series[5].markets[0].proofHash, result.series[6].markets[0].proofHash)
  assertAdvance(project(rows.slice(0, 4), []), result)
  assert.throws(() => assertAdvance(result, project(rows.slice(0, 4), [])))
  assert.throws(() => project([rows[0], rows[0]], []), /INDEX_DUPLICATE_RECEIPT/)
  assert.deepEqual(dedupe([rows[0], rows[0]]), [rows[0]])
  assert.throws(() => dedupe([rows[0], { ...rows[0], hash: digest(2000) }]))
})

test('reverted or voided calls have distinct states and no invented lock data', () => {
  const [one, two] = sample()
  const failed: Receipt = { ...one, result: null, sourceMarketId: null, priceE8: null, proofHash: null }
  const voided: Receipt = {
    ...two,
    result: 'VOID',
    sourceMarketId: 0,
    priceE8: '0',
    proofHash: zeroHash,
    time: two.time + 86400,
  }
  const result = project([failed, voided], [])
  assert.deepEqual(result.totals, {
    expected: 112,
    confirmed: 0,
    first: 0,
    shared: 0,
    voided: 1,
    failed: 1,
    unobserved: 110,
  })
  assert.equal(result.series[0].markets[0].status, 'failed')
  assert.equal(result.series[0].markets[1].status, 'voided')
  assert.equal(result.series[0].markets[1].priceE8, null)
  assert.equal(result.series[0].markets[2].status, 'unobserved')
  assert.throws(
    () => marketRow(two.series, two.marketId, { ...voided, time: two.time }),
    /INDEX_RECEIPT_MISMATCH/,
  )
})

test('rejects wrong deployments, times, proof conflicts, duplicated txs and hidden scope expansion', () => {
  const rows = sample()
  const one = rows[0]
  for (const bad of [
    { ...one, hash: zeroHash },
    { ...one, priceE8: '0' },
    { ...one, time: one.time - 6 },
    { ...one, block: '1' },
    { ...one, proofHash: zeroHash },
    { ...one, marketId: 2 },
    { ...one, contract: rows[9].contract },
    { ...one, result: 'NO' as const },
  ])
    assert.throws(() => project([bad], []))
  assert.throws(
    () => project([...rows.slice(0, -1), { ...rows.at(-1)!, proofHash: digest(999) }], []),
    /INDEX_PRICE_CONFLICT/,
  )
  assert.throws(() => project([one, { ...rows[1], hash: one.hash }], []), /INDEX_DUPLICATE_RECEIPT/)
  for (const args of [
    [],
    ['--empty', '--roll', 'a'],
    ['--empty', '--require-complete'],
    ['--empty', '--check', '--write'],
    ['--expected', '111'],
    ['--rpc', 'https://example.invalid'],
    ['--keeper', '--write'],
    ['--roll', 'a'],
  ])
    assert.throws(() => parseArgs(args))
})

test('final acceptance includes every observed settlement and all four rollover receipts', () => {
  const phase = parseArgs(['--expected', '112', '--keeper', 'main', '--require-complete', '--json'])
  assert(phase.json && phase.expected === 112 && !phase.roll.length)
  assert.throws(
    () => parseArgs(['--expected', '112', '--keeper', 'main', '--roll', 'updates']),
    /INDEX_BASE_ONLY/,
  )
  const data = project(sample(), [])
  requireComplete(data)
  assert.throws(() => requireComplete(project(sample().slice(1), [])), /INDEX_INCOMPLETE/)
  const extra = {
    ...data,
    totals: { ...data.totals, expected: 122, confirmed: 122, first: 34, shared: 88 },
  }
  assert.throws(() => requireComplete(extra), /INDEX_MISSING_ROLL_REPORT/)
})
