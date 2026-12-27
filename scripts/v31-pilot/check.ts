import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { keccak256, zeroHash } from 'viem'
import { isRecord } from '../../src/agents/protocol'
import { curveQuote } from '../../src/eth/pricing'
import { V3Reader, viewMarket } from '../../src/v3/reader'
import { dollar } from '../../src/v3/protocol'
import { seriesBySlug } from '../../src/v31/series/registry'

export const reviewed = createHash('sha256')
  .update(readFileSync(new URL('../../packages/python/oddsflock.py', import.meta.url)))
  .digest('hex')
const stages = ['sdk', 'input', 'discover', 'upcoming', 'markets', 'quote', 'validate', 'complete']
const errors = [
  'SDK_UNREADABLE',
  'USAGE',
  'NETWORK_UNAVAILABLE',
  'REDIRECT_REJECTED',
  'HTTP_ERROR',
  'UNVERIFIED_RESPONSE',
  'NO_OPEN_MARKET',
  'STALE_BLOCK',
  'QUOTE_EXPIRED',
  'INCONSISTENT_BLOCKS',
  'QUOTE_CHANGED',
  'INVALID_QUOTE',
  'CHECK_FAILED',
]
const fields =
  'schema sdkSha256 chainId testnet stage elapsedMs firstQuoteMs quoted under300s ok error market'
const marketKeys =
  'asset series contract marketId targetE8 closesAt action side shares amountMicro beforeYesBps deadline blockHeight blockHash blockTime'
function need(ok: unknown, code = 'INVALID_REPORT'): asserts ok {
  if (!ok) throw Error(code)
}
function exact(value: unknown, keys: string): asserts value is Record<string, unknown> {
  need(
    isRecord(value) &&
      Object.keys(value).sort().join(' ') === keys.split(' ').sort().join(' ') &&
      keys.split(' ').every((name) => Object.hasOwn(value, name)),
  )
}
function quote(m: unknown) {
  exact(m, marketKeys)
  const { series: slug, marketId, blockTime, blockHash, blockHeight, amountMicro, beforeYesBps } = m
  const group = typeof slug === 'string' && seriesBySlug(slug)
  need(
    group &&
      typeof marketId === 'number' &&
      Number.isSafeInteger(marketId) &&
      marketId >= 1 &&
      marketId <= group.catalogue.length,
  )
  const terms = group.catalogue[marketId - 1]
  need(
    m.contract === group.net.address &&
      m.asset === terms.asset &&
      m.targetE8 === terms.targetE8 &&
      m.closesAt === terms.closesAt &&
      m.action === 'buy' &&
      m.side === 'YES' &&
      m.shares === 1,
  )
  need(
    typeof blockTime === 'number' &&
      Number.isSafeInteger(blockTime) &&
      blockTime > 0 &&
      terms.closesAt > blockTime + 5 &&
      m.deadline === Math.min(blockTime + 90, terms.closesAt - 1),
  )
  need(
    typeof blockHash === 'string' &&
      /^0x[0-9a-f]{64}$/.test(blockHash) &&
      blockHash !== zeroHash &&
      typeof blockHeight === 'string' &&
      /^[1-9]\d{0,17}$/.test(blockHeight) &&
      BigInt(blockHeight) >= group.net.block,
  )
  need(
    typeof amountMicro === 'string' &&
      /^[1-9]\d{0,6}$/.test(amountMicro) &&
      BigInt(amountMicro) <= dollar &&
      typeof beforeYesBps === 'number' &&
      Number.isSafeInteger(beforeYesBps) &&
      beforeYesBps > 0 &&
      beforeYesBps < 10000,
  )
  return { group, marketId, blockTime, blockHeight, blockHash, amountMicro, beforeYesBps }
}

export function parseResults(body: string) {
  // Only verbatim one-line output from this checkout's reviewed client.
  const lines = body.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  need(lines.length >= 1 && lines.length <= 100 && new Set(lines).size === lines.length)
  return lines.map((line) => {
    need(line.length >= 128 && line.length <= 4096)
    const doc: unknown = JSON.parse(line)
    exact(doc, fields)
    need(
      JSON.stringify(doc) === line &&
        doc.schema === 'oddsflock.first-quote.v1' &&
        doc.chainId === 84538453 &&
        doc.testnet === true &&
        doc.sdkSha256 === reviewed,
    )
    const { elapsedMs, firstQuoteMs, quoted, error, stage } = doc
    need(
      typeof elapsedMs === 'number' &&
        Number.isSafeInteger(elapsedMs) &&
        elapsedMs >= 0 &&
        typeof stage === 'string' &&
        stages.includes(stage) &&
        typeof quoted === 'boolean',
    )
    const ok = quoted && elapsedMs < 300000
    need(doc.under300s === ok && doc.ok === ok)
    if (quoted) {
      need(stage === 'complete' && firstQuoteMs === elapsedMs && error === (ok ? null : 'TARGET_MISSED'))
      return { ok, stage, firstQuoteMs: elapsedMs, market: quote(doc.market) }
    }
    need(
      stage !== 'complete' &&
        firstQuoteMs === null &&
        doc.market === null &&
        typeof error === 'string' &&
        errors.includes(error),
    )
    return { ok, stage, firstQuoteMs: null, market: null }
  })
}

type Row = ReturnType<typeof parseResults>[number]
type Market = NonNullable<Row['market']>

// A direct, fixed RPC check of historical code, block and one-share cost.
// It does not prove that a particular party ran the CLI or how long it took.
export async function recheckQuote(m: Market) {
  const { net } = m.group
  const reader = await V3Reader.open(net)
  const blockNumber = BigInt(m.blockHeight)
  need(blockNumber <= reader.head.number)
  const at = { ...reader.at, blockNumber }
  const id = BigInt(m.marketId)
  const [block, code, value, amount] = await Promise.all([
    reader.client.getBlock({ blockNumber }),
    reader.client.getCode({ address: net.address, blockNumber }),
    reader.client.readContract({ ...at, functionName: 'market', args: [id] }),
    reader.client.readContract({ ...at, functionName: 'quote', args: [id, true, true, 1n] }),
  ])
  need(
    block.hash === m.blockHash &&
      block.number === blockNumber &&
      Number(block.timestamp) === m.blockTime &&
      code &&
      keccak256(code) === net.runtimeHash,
  )
  const row = viewMarket(value, m.marketId, m.blockTime, net, reader.count)
  const expected = curveQuote(
    { yesReserve: BigInt(row.yesReserveMicro), noReserve: BigInt(row.noReserveMicro) },
    true,
    true,
    1n,
    dollar,
  )
  need(
    row.status === 'open' &&
      amount === expected &&
      amount === BigInt(m.amountMicro) &&
      row.yesBps === m.beforeYesBps,
  )
  const after = await reader.client.getBlock({ blockNumber })
  need(after.hash === block.hash && after.number === block.number)
  await reader.confirm()
}

export function summarize(rows: Row[]) {
  const times: number[] = []
  const failures: Record<string, number> = {}
  for (const r of rows) {
    if (r.firstQuoteMs !== null) times.push(r.firstQuoteMs)
    else failures[r.stage] = (failures[r.stage] ?? 0) + 1
  }
  times.sort((a, b) => a - b)
  const p = (n: number) => (times.length ? times[Math.ceil((n * times.length) / 100) - 1] : null)
  return {
    sdkSha256: reviewed,
    reports: rows.length,
    quoted: times.length,
    under300s: rows.filter((r) => r.ok).length,
    failed: rows.length - times.length,
    firstQuoteP50Ms: p(50),
    firstQuoteP95Ms: p(95),
    failedByStage: failures,
    independentTeams: null,
    timingVerified: false,
  }
}
