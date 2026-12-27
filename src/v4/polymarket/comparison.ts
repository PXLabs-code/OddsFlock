import type { Period } from '../types'
import { addressOf, check } from './fields'
import { walkClosed } from './closed'
import { PublicReads } from './source'

type Cold = {
  asOf: number
  positions: number
  rows: { address: string; roiBps: number | null }[]
}

// Validate the full batch before issuing the first request. Never take
// URLs, query strings, arbitrary parameters or cursors from a file.
export function comparisonInput(data: unknown, now: number) {
  const input = data as { version?: string; reports?: { period: Period; cold: Cold }[] }
  check(
    input &&
      (input.version === '4.1' || input.version === '4.2') &&
      Array.isArray(input.reports) &&
      input.reports.length === 4,
  )
  const periods = new Set(['day', 'week', 'month', 'all'])
  return input.reports.map(({ period, cold }) => {
    check(periods.delete(period))
    check(Number.isSafeInteger(cold.asOf) && cold.asOf > 0 && cold.asOf <= now)
    check(
      Number.isSafeInteger(cold.positions) &&
        cold.positions >= 0 &&
        Array.isArray(cold.rows) &&
        cold.rows.length <= 10,
    )
    const addresses = new Set<string>()
    const rows = cold.rows.map(({ address, roiBps }) => {
      const user = addressOf(address)
      check(!addresses.has(user) && (roiBps === null || Number.isSafeInteger(roiBps)))
      addresses.add(user)
      return { address: user, roiBps }
    })
    return { period, cold: { asOf: cold.asOf, positions: cold.positions, rows } }
  })
}

export async function compareWindow(reader: PublicReads, period: Period, cold: Cold) {
  const start = reader.now()
  const deadline = reader.deadline()
  const rows = await Promise.all(
    cold.rows.map(async ({ address, roiBps }) => {
      const latest = await walkClosed(reader, address, period, cold.asOf, deadline, 'board').catch(
        () => null,
      )
      return {
        prior: roiBps,
        after: latest?.closed.roiBps ?? null,
        failed: !latest,
        missingCost: !!latest?.coverage?.missingCost,
        incomplete: latest?.closed.reason === 'incomplete',
      }
    }),
  )
  return {
    period,
    asOf: cold.asOf,
    elapsedMs: reader.now() - start,
    priorRequests: cold.positions,
    requests: reader.takeStats().positions,
    count: rows.length,
    prior: rows.filter((r) => r.prior !== null).length,
    after: rows.filter((r) => r.after !== null).length,
    gained: rows.filter((r) => r.prior === null && r.after !== null).length,
    lost: rows.filter((r) => r.prior !== null && r.after === null).length,
    changed: rows.filter((r) => r.prior !== null && r.after !== null && r.prior !== r.after).length,
    failed: rows.filter((r) => r.failed).length,
    missingCost: rows.filter((r) => r.missingCost).length,
    pageLimit: rows.filter((r) => r.incomplete && !r.missingCost).length,
  }
}
