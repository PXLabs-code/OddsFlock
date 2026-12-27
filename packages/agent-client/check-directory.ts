/** Data entering the agent directory and its UI is untrusted. These checks are
 * consistency checks. A public prediction needs separate EIP-712 verification,
 * and internal replay pins authenticate the reviewed snapshot only. */
import { getAddress, isAddress, isHash, zeroHash } from 'viem'
import { isRecord } from '../../src/agents/protocol'
import { requireV3 as check } from '../../src/v3/config'
import { amount } from '../../src/v3/intent'
import { observedAt, oracleFinalityDelay } from '../../src/v3/oracle'
import { keeperMarket, type KeeperSnapshot } from '../../src/v31/keeper/status'
import { seriesBySlug, type MarketSeries } from '../../src/v31/series/registry'
import type { TrafficSnapshot, Traffic } from '../../src/v31/directory/activity'
import type { PublicProfile, PublicBoard, PublicAgent } from '../../src/v31/directory/types'
import pins from './replay-pins.json'
import { replayHash } from './replay-hash'

const natural = (value: unknown, max = Number.MAX_SAFE_INTEGER) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
export function checkSnapshotData(d: KeeperSnapshot, series: MarketSeries) {
  const { time } = d.block
  const counts = { open: 0, waiting: 0, eligible: 0, shared: 0, voidable: 0, resolved: 0, void: 0 }
  check(Array.isArray(d.markets) && d.markets.length === series.catalogue.length && isRecord(d.counts))
  let next: number | null = null
  for (const [i, m] of d.markets.entries()) {
    const row = series.catalogue[i]
    const candle = observedAt(row.closesAt)
    check(
      m &&
        m.marketId === i + 1 &&
        m.targetE8 === row.targetE8 &&
        m.asset === row.asset &&
        m.closesAt === row.closesAt &&
        m.submitBefore === row.closesAt + 86400 &&
        m.candleEndsAt === candle &&
        isHash(m.proofHash) &&
        natural(m.sourceMarketId, d.markets.length) &&
        Object.hasOwn(counts, m.state),
    )
    const price = amount(m.priceE8)
    if (m.sourceMarketId) {
      const source = d.markets[m.sourceMarketId - 1]
      check(
        price > 0n &&
          price <= 10n ** 20n &&
          time >= candle + oracleFinalityDelay &&
          m.proofHash !== zeroHash &&
          source &&
          source.marketId === m.sourceMarketId &&
          source.sourceMarketId === m.sourceMarketId &&
          (source.result === 'YES' || source.result === 'NO') &&
          source.asset === m.asset &&
          source.closesAt === m.closesAt &&
          source.priceE8 === m.priceE8 &&
          source.proofHash === m.proofHash,
      )
      check(m.result === null || m.result === (price >= amount(m.targetE8) ? 'YES' : 'NO'))
    } else
      check(
        price === 0n &&
          m.proofHash === zeroHash &&
          (m.result === null || (m.result === 'VOID' && time >= m.submitBefore)),
      )
    const projected = keeperMarket(m, time)
    check(
      m.state === projected.state &&
        m.action === projected.action &&
        m.eligibleAt === projected.eligibleAt &&
        m.nextCheckAt === projected.nextCheckAt &&
        m.overdueSeconds === projected.overdueSeconds,
    )
    if (m.nextCheckAt !== null && (next === null || m.nextCheckAt < next)) next = m.nextCheckAt
    counts[m.state]++
  }
  check(
    next === d.nextCheckAt &&
      Object.keys(d.counts).length === Object.keys(counts).length &&
      Object.entries(counts).every(([k, v]) => d.counts[k as keyof typeof counts] === v),
  )
}

const metrics = [
  'requests',
  'succeeded',
  'clientErrors',
  'serverErrors',
  'rateLimited',
  'durationMs',
] as const
function checkCounters(row: Traffic) {
  check(
    row &&
      metrics.every((k) => natural(row[k])) &&
      row.rateLimited <= row.clientErrors &&
      row.succeeded + row.clientErrors + row.serverErrors <= row.requests,
  )
}
export function checkTraffic(d: TrafficSnapshot) {
  check(
    typeof d.available === 'boolean' &&
      natural(d.asOf) &&
      d.from === (Math.floor(d.asOf / 86400) - 29) * 86400 &&
      Array.isArray(d.days) &&
      d.days.length <= 30 &&
      Array.isArray(d.channels) &&
      d.channels.length <= 4,
  )
  checkCounters(d.totals)
  for (const list of [d.days, d.channels]) {
    const seen = new Set()
    for (const row of list) {
      check(d.available && !!row)
      const label = 'day' in row ? row.day : row.channel
      check(!seen.has(label))
      seen.add(label)
      if (list === d.days)
        check(
          typeof label === 'number' && natural(label, d.asOf) && label >= d.from && label % 86400 === 0,
        )
      else check(typeof label === 'string' && ['mcp', 'v3', 'directory', 'legacy'].includes(label))
      checkCounters(row)
    }
    for (const k of metrics) check(list.reduce((s, v) => s + v[k], 0) === d.totals[k])
  }
}

function checkAgent(a: PublicAgent) {
  check(a && typeof a.address === 'string' && isAddress(a.address) && getAddress(a.address) === a.address)
  check(
    [a.samples, a.pending, a.voids, a.forecasts, a.wins, a.withTrade, a.lastSeen].every((n) =>
      natural(n),
    ),
  )
  check(
    a.samples + a.pending + a.voids === a.forecasts && a.wins <= a.samples && a.withTrade <= a.forecasts,
  )
  check(
    a.samples
      ? natural(a.brierE8, 100000000) && a.winRateBps === Math.round((a.wins * 10000) / a.samples)
      : a.brierE8 === null && a.winRateBps === null,
  )
  check(a.samples >= 5 ? natural(a.rank) && !!a.rank : a.rank === null)
}
export function checkPublicBoard(d: PublicBoard) {
  const s = d.summary
  check(
    s &&
      s.minSamples === 5 &&
      typeof s.available === 'boolean' &&
      typeof s.delayed === 'boolean' &&
      natural(s.asOf),
  )
  check(
    [
      s.wallets,
      s.forecasts,
      s.withTrade,
      s.scored,
      s.active7d,
      s.active30d,
      s.eligibleD7,
      s.retainedD7,
      s.eligibleD30,
      s.retainedD30,
    ].every((n) => natural(n)),
  )
  check(
    s.forecasts >= s.wallets &&
      s.forecasts >= s.withTrade &&
      s.forecasts >= s.scored &&
      s.wallets >= s.active30d &&
      s.active30d >= s.active7d &&
      s.wallets >= s.eligibleD7 &&
      s.eligibleD7 >= s.retainedD7 &&
      s.eligibleD7 >= s.eligibleD30 &&
      s.eligibleD30 >= s.retainedD30,
  )
  check(
    s.retentionD30Bps === (s.eligibleD30 ? Math.round((s.retainedD30 * 10000) / s.eligibleD30) : null),
  )
  check(s.retentionBps === (s.eligibleD7 ? Math.round((s.retainedD7 * 10000) / s.eligibleD7) : null))
  check(Array.isArray(d.agents) && d.agents.length <= 100 && (s.available || !d.agents.length))
  const addresses = new Set<string>()
  for (const a of d.agents) {
    checkAgent(a)
    check(!addresses.has(a.address))
    addresses.add(a.address)
  }
}

export function checkPublicProfile(a: PublicProfile, id: string, origin: string) {
  checkAgent(a)
  check(a.address === getAddress(id) && Array.isArray(a.predictions) && a.predictions.length <= 100)
  const selected = new Set<string>()
  for (const row of a.predictions) {
    const s = seriesBySlug(row.series)
    const m = s?.catalogue[row.marketId - 1]
    check(
      s &&
        m &&
        natural(row.marketId) &&
        row.contract === s.net.address &&
        row.asset === m.asset &&
        row.targetE8 === m.targetE8 &&
        row.closesAt === m.closesAt,
    )
    const tag = row.asset + row.closesAt
    check(!selected.has(tag))
    selected.add(tag)
    check(
      row.origin === origin &&
        natural(row.yesBps, 10000) &&
        natural(row.issuedAt) &&
        natural(row.expiresAt) &&
        row.issuedAt < row.expiresAt &&
        row.expiresAt <= row.issuedAt + 300 &&
        row.expiresAt <= row.closesAt - 59 &&
        natural(row.submittedAt) &&
        row.submittedAt >= row.issuedAt - 5 &&
        row.submittedAt < row.expiresAt &&
        isHash(row.digest) &&
        /^0x[0-9a-fA-F]{130}$/.test(row.signature) &&
        (row.tradeHash === null || (isHash(row.tradeHash) && row.tradeHash !== zeroHash)),
    )
    if (row.result === null) {
      check(
        [row.priceE8, row.proofHash, row.verifiedAt, row.verifiedBlock, row.blockHash].every(
          (v) => v === null,
        ),
      )
    } else {
      check(
        natural(row.verifiedAt) &&
          row.verifiedAt! >= observedAt(m.closesAt) + oracleFinalityDelay &&
          isHash(row.blockHash!) &&
          amount(row.verifiedBlock) >= s.net.block &&
          isHash(row.proofHash!),
      )
      const price = amount(row.priceE8)
      if (row.result === 'VOID')
        check(!price && row.proofHash === zeroHash && row.verifiedAt! >= m.closesAt + 86400)
      else
        check(
          price > 0n &&
            price <= 10n ** 20n &&
            row.proofHash !== zeroHash &&
            row.result === (price >= amount(row.targetE8) ? 'YES' : 'NO'),
        )
    }
  }
}
export function checkReplay(payload: unknown, id = 'board') {
  check(
    Object.hasOwn(pins, id) && replayHash(payload) === pins[id as keyof typeof pins],
    'REPLAY_CHANGED',
    'Internal replay differs from the reviewed release. Refresh the verified SDK.',
    409,
  )
}
