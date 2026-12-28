// Node 24+. Read an offline SQLite snapshot under one read transaction.
// The report is aggregate only. It never outputs account or market identifiers.
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

function integer(value, nonnegative = false) {
  if (!Number.isSafeInteger(value) || (nonnegative && value < 0)) throw Error('INVALID_NUMBER')
  return BigInt(value)
}
function assertState(ok) {
  if (!ok) throw Error('INVALID_STATE')
}
const unsigned = (value) => integer(value, true)

function reconcileAccount(a, batches, report) {
  const capital = unsigned(a.capital),
    cash = unsigned(a.cash),
    realized = integer(a.realized)
  let cost = 0n
  const plans = new Set(a.plans.map((p) => p.target.source + '-' + p.target.address))
  assertState(plans.size === a.plans.length)
  const holdings = new Map()
  const markets = new Map()
  for (const lot of a.lots) {
    const id = lot.target + ':' + lot.asset
    assertState(plans.has(lot.target) && !holdings.has(id))
    const shares = unsigned(lot.shares)
    assertState(shares > 0n)
    assertState(
      !!lot.asset && !!lot.market && (!markets.has(lot.asset) || markets.get(lot.asset) === lot.market),
    )
    markets.set(lot.asset, lot.market)
    if (lot.recentBuys !== undefined) {
      assertState(
        !!lot.recentBuys && typeof lot.recentBuys === 'object' && !Array.isArray(lot.recentBuys),
      )
      let recent = 0n
      for (const [at, size] of Object.entries(lot.recentBuys)) {
        assertState(/^[1-9]\d{0,11}$/.test(at) && unsigned(size) > 0n)
        recent += unsigned(size)
      }
      assertState(recent <= shares)
    }
    holdings.set(id, { shares, cost: unsigned(lot.cost) })
    cost += unsigned(lot.cost)
  }
  if (cash + cost !== capital + realized) report.unbalanced++
  let balance = capital,
    gains = 0n,
    legacy = false,
    mismatch = false,
    duplicate = false
  const replay = new Map(),
    seen = new Set()
  for (const batch of batches) {
    const rows = JSON.parse(batch.entries)
    assertState(Array.isArray(rows))
    for (const line of rows) {
      report.lines++
      const amount = unsigned(line.amount),
        gain = integer(line.gain)
      const action = line.action
      assertState(typeof action === 'string')
      const buy = action === '跟随买入'
      const sell = /^(跟随卖出|手动平仓|止盈|止损|结算)( · 部分成交)?$/.test(action)
      const skip = /^(未成交|跳过) · /.test(action)
      if (!buy && !sell && !skip) throw Error('UNKNOWN_ACTION')
      if (skip && (amount !== 0n || gain !== 0n)) mismatch = true
      if (buy && (gain !== 0n || amount <= 0n)) mismatch = true
      if (!skip) {
        balance += buy ? -amount : amount
        gains += gain
      }
      if (balance < 0n || (line.cashAfter !== undefined && balance !== unsigned(line.cashAfter)))
        mismatch = true
      if (line.sourceId) {
        const identity = JSON.stringify([line.target, line.sourceId])
        if (seen.has(identity)) duplicate = true
        seen.add(identity)
      }
      if (skip) continue
      if (
        line.asset === undefined ||
        line.basis === undefined ||
        line.shares === undefined ||
        line.cashAfter === undefined ||
        (action.startsWith('跟随') && !line.sourceId)
      ) {
        legacy = true
        continue
      }
      if (legacy) continue
      const id = line.target + ':' + line.asset
      const h = replay.get(id) ?? { shares: 0n, cost: 0n }
      const shares = unsigned(line.shares),
        basis = unsigned(line.basis)
      if (shares <= 0n || (buy && basis !== amount) || (sell && amount - basis !== gain)) mismatch = true
      if (sell && (h.shares < shares || !h.shares || (h.cost * shares) / h.shares !== basis))
        mismatch = true
      if (action.startsWith('跟随卖出') && line.eligibleShares !== undefined) {
        const eligible = unsigned(line.eligibleShares)
        const original = unsigned(line.sourceBefore)
        const originalSold = unsigned(line.sourceShares)
        if (
          !original ||
          originalSold > original ||
          eligible > h.shares ||
          shares > (eligible * originalSold) / original
        )
          mismatch = true
      }
      h.shares += buy ? shares : -shares
      h.cost += buy ? basis : -basis
      if (line.remaining !== undefined && unsigned(line.remaining) !== h.shares) mismatch = true
      if (!h.shares && !h.cost) replay.delete(id)
      else replay.set(id, h)
    }
  }
  if (!legacy) {
    if (holdings.size !== replay.size) mismatch = true
    for (const [id, h] of holdings) {
      const computed = replay.get(id)
      if (computed?.shares !== h.shares || computed?.cost !== h.cost) mismatch = true
    }
  }
  if (balance !== cash || gains !== realized || mismatch) report.historyMismatch++
  if (legacy) report.legacy++
  if (duplicate) report.duplicateSource++
}

export function reconcile(filename) {
  const report = {
    accounts: 0,
    lines: 0,
    unbalanced: 0,
    historyMismatch: 0,
    duplicateSource: 0,
    invalid: 0,
    legacy: 0,
    integrity: false,
    foreignKeys: false,
  }
  const db = new DatabaseSync(filename, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
    report.integrity = db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok'
    report.foreignKeys = !db.prepare('PRAGMA foreign_key_check').get()
    const history = db.prepare('SELECT entries FROM paper_history WHERE owner=? ORDER BY id')
    for (const row of db.prepare('SELECT owner,portfolio FROM paper_accounts').iterate()) {
      report.accounts++
      try {
        reconcileAccount(JSON.parse(row.portfolio), history.iterate(row.owner), report)
      } catch {
        report.invalid++
      }
    }
    db.exec('COMMIT')
    return report
  } finally {
    db.close()
  }
}
export function passed(report) {
  return (
    report.integrity &&
    report.foreignKeys &&
    report.unbalanced === 0 &&
    report.historyMismatch === 0 &&
    report.duplicateSource === 0 &&
    report.invalid === 0 &&
    report.legacy === 0
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4 || process.argv[2] !== '--read-only') {
    console.error('Usage: node scripts/reconcile-paper.mjs --read-only <offline-backup.sqlite>')
    process.exitCode = 2
  } else
    try {
      const report = reconcile(process.argv[3])
      console.log(JSON.stringify(report))
      if (!passed(report)) process.exitCode = 1
    } catch {
      console.error('Cannot verify this SQLite backup. Check format, permissions and complete schema.')
      process.exitCode = 2
    }
}
