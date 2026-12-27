import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isHash, type Hash } from 'viem'
import { V3Reader, stamp, viewMarket } from '../../src/v3/reader'
import { receiptV3 } from '../../src/v3/receipt'
import type { V3Block, V3Market } from '../../src/v3/types'
import { seriesBySlug } from '../../src/v31/series/registry'
import type { Control } from './control'
import { checkPrior, type inventory } from './engine'
import { check, checkTargets, type Target } from './policy'

type Snapshot = Awaited<ReturnType<typeof inventory>>
type Tx = { hash: Hash; block: string; blockHash: Hash; paidWei: string }
type Entry = Pick<
  V3Market,
  'marketId' | 'targetE8' | 'sourceMarketId' | 'result' | 'priceE8' | 'proofHash'
> & { tx: Tx | null }

function entry(m: Omit<Entry, 'tx'>, tx: Tx | null): Entry {
  const { marketId, targetE8, result, priceE8, sourceMarketId, proofHash } = m
  check(
    result && (result === 'VOID' || (BigInt(priceE8) >= BigInt(targetE8) ? 'YES' : 'NO') === result),
    'INCOMPLETE_REPORT',
  )
  return { marketId, targetE8, result, priceE8, sourceMarketId, proofHash, tx }
}
function report(target: Target, asset: string, closesAt: number, snapshot: V3Block, markets: Entry[]) {
  return {
    format: 'predictx-settlement/1',
    series: target.slug,
    chainId: target.net.chainId,
    contract: target.net.address,
    asset,
    closesAt,
    snapshot,
    markets,
    verifiedReceipts: markets.filter((m) => m.tx).length,
    observedOnly: markets.filter((m) => !m.tx).length,
    keeperGasPaidWei: String(markets.reduce((sum, m) => sum + BigInt(m.tx?.paidWei ?? 0), 0n)),
  }
}
type Summary = ReturnType<typeof report>
function load(path: string) {
  const stat = lstatSync(path)
  check(stat.isFile() && stat.size > 0 && stat.size <= 128 * 1024, 'INVALID_REPORT')
  return JSON.parse(readFileSync(path, 'utf8')) as Summary
}

// No timestamps from the operator, local file paths, API bodies, account
// material, or serialized signed bytes are copied into a release artifact.
function publish(dir: string, name: string, summary: Summary) {
  mkdirSync(dir, { mode: 0o700, recursive: true })
  const stat = lstatSync(dir)
  check(
    stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid?.(),
    'UNSAFE_REPORT_PATH',
  )
  const file = join(dir, name)
  if (lstatSync(file, { throwIfNoEntry: false })) {
    const old = load(file)
    check(
      JSON.stringify(old) === JSON.stringify({ ...summary, snapshot: old.snapshot }),
      'REPORT_CONFLICT',
    )
    return false
  }
  const temp = join(dir, '.writing-' + randomUUID())
  const fd = openSync(temp, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(summary, null, 2) + '\n')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    linkSync(temp, file)
  } finally {
    unlinkSync(temp)
  }
  const folder = openSync(dir, 'r')
  try {
    fsyncSync(folder)
  } finally {
    closeSync(folder)
  }
  return true
}

export function writeReports(target: Target, snapshot: Snapshot, ctl: Control) {
  checkTargets([target])
  check(
    target.net.address === snapshot.contract &&
      /^[a-z][a-z0-9-]{0,47}$/.test(target.slug) &&
      snapshot.markets.length === target.ids.length &&
      target.ids.every((id) => snapshot.markets.some((m) => m.marketId === id)),
    'REPORT_SCOPE_MISMATCH',
  )
  const groups = new Map<string, Snapshot['markets']>()
  for (const m of snapshot.markets) {
    const key = m.asset + '-' + m.closesAt
    const group = groups.get(key) ?? []
    group.push(m)
    groups.set(key, group)
  }
  const outputs: string[] = []
  for (const [key, rows] of groups) {
    if (rows.some((r) => !r.result)) continue
    check(/^[A-Z0-9]+-[1-9][0-9]+$/.test(key), 'INVALID_REPORT')
    const entries = rows.map((row) => {
      const job = { target, id: row.marketId }
      checkPrior(job, row, ctl)
      const prior = ctl.journal.find(job)
      return entry(
        row,
        prior?.receipt
          ? {
              hash: prior.tx.hash,
              block: prior.receipt.block,
              blockHash: prior.receipt.blockHash,
              paidWei: prior.receipt.paid,
            }
          : null,
      )
    })
    const item = report(target, rows[0].asset, rows[0].closesAt, snapshot.block, entries)
    const name =
      [snapshot.chainId, target.slug, key, rows[0].marketId, rows.at(-1)?.marketId].join('-') + '.json'
    if (publish(join(ctl.journal.dir, 'reports'), name, item))
      ctl.emit('group_complete', {
        name,
        verifiedReceipts: item.verifiedReceipts,
        observedOnly: item.observedOnly,
        keeperGasPaidWei: item.keeperGasPaidWei,
      })
    outputs.push(name)
  }
  return outputs
}

// Verify a public file without the operator's journal. File contents cannot
// select an RPC URL, account, oracle, custom endpoint, or call target.
export async function verifyReport(path: string, local?: Target) {
  return (await verifyReportBlock(path, local)).summary
}

// A report covers a single contract and historical block. Keep one verified
// chain head for the entire inspection, including the indexer's independent
// inclusion checks. A failed or stale inspection discards the whole group.
export async function verifyReportBlock(path: string, local?: Target, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const claimed = load(path)
  check(
    claimed &&
      claimed.format === 'predictx-settlement/1' &&
      Array.isArray(claimed.markets) &&
      claimed.markets.length > 0 &&
      claimed.markets.length <= 64 &&
      claimed.snapshot &&
      typeof claimed.snapshot.height === 'string' &&
      /^[1-9]\d{0,19}$/.test(claimed.snapshot.height),
    'INVALID_REPORT',
  )
  const ids = claimed.markets.map((m) => m?.marketId)
  check(
    ids.every((id, i) => Number.isSafeInteger(id) && (!i || id > ids[i - 1])),
    'INVALID_REPORT',
  )
  const series = seriesBySlug(claimed.series)
  check(local ? local.net.chainId === 31337 : series, 'UNSUPPORTED_DEPLOYMENT')
  const target: Target = local ? { ...local, ids } : { slug: series!.slug, net: series!.net, ids }
  checkTargets([target])
  const { net } = target
  check(net.chainId === claimed.chainId && net.address === claimed.contract, 'REPORT_SCOPE_MISMATCH')
  const reader = await V3Reader.open(net)
  const number = BigInt(claimed.snapshot.height)
  check(net.block <= number && number <= reader.head.number, 'INVALID_REPORT')
  signal?.throwIfAborted()
  const snap = stamp(await reader.client.getBlock({ blockNumber: number }))
  const actual: Entry[] = []
  for (const id of ids) reader.ensureId(id)
  // The existing read-only transport batches up to five calls. Only batch
  // historical state reads here. Each receipt retains its separate checks.
  for (let start = 0; start < ids.length; start += 5) {
    signal?.throwIfAborted()
    const group = claimed.markets.slice(start, start + 5)
    const states = await Promise.all(
      group.map(({ marketId }) =>
        reader.client.readContract({
          ...reader.at,
          blockNumber: number,
          functionName: 'market',
          args: [BigInt(marketId)],
        }),
      ),
    )
    for (const [offset, row] of group.entries()) {
      signal?.throwIfAborted()
      const id = row.marketId
      const market = viewMarket(states[offset], id, snap.time, net, reader.count)
      check(
        market.asset === claimed.asset && market.closesAt === claimed.closesAt,
        'REPORT_SCOPE_MISMATCH',
      )
      let tx: Tx | null = null
      if (row.tx !== null) {
        check(row.tx && isHash(row.tx.hash), 'INVALID_REPORT')
        const r = await receiptV3(reader, row.tx.hash)
        check(
          r.marketId === id &&
            r.result === market.result &&
            r.sourceMarketId === market.sourceMarketId &&
            r.priceE8 === market.priceE8 &&
            r.proofHash === market.proofHash &&
            r.action === (r.result === 'VOID' ? 'voidMarket' : 'settle') &&
            r.status === 'confirmed' &&
            BigInt(r.confirmations) >= 2n &&
            BigInt(r.inclusion.height) < number,
          'RECEIPT_MISMATCH',
        )
        signal?.throwIfAborted()
        await reader.confirm()
        tx = {
          hash: r.hash,
          block: r.inclusion.height,
          blockHash: r.inclusion.hash,
          paidWei: r.gasPaidWei,
        }
      }
      actual.push(entry(market, tx))
    }
  }
  signal?.throwIfAborted()
  const end = await reader.client.getBlock({ blockNumber: number })
  check(snap.hash === end.hash && end.number === number && snap.time === Number(end.timestamp), 'REORG')
  const fresh = report(target, claimed.asset, claimed.closesAt, snap, actual)
  check(JSON.stringify(fresh) === JSON.stringify(claimed), 'REPORT_MISMATCH')
  return { summary: fresh, reader }
}
