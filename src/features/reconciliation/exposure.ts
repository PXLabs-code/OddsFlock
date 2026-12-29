import { abs, add, atoms, hash, point, requireFact } from './amount'
import { isToken, type Audit } from './model'
import { legs, type reconcileTransactions } from './transactions'
import type { valueSnapshot } from './valuation'

// Optional grouping by a reviewed event map. Never use a title, URL slug,
// or a coincident settlement time as a proxy for sharing an event.
export function exposure(
  a: Audit,
  opening: ReturnType<typeof valueSnapshot>,
  closing: ReturnType<typeof valueSnapshot>,
  events: ReturnType<typeof reconcileTransactions>['events'],
  economic: bigint | null,
) {
  if (!a.eventMap?.length) return { status: 'NO_MAPPING' as const, dominant: false }
  const mapping = new Map<string, string>()
  const conditions = new Map<string, string>(),
    markets = new Map<string, string>()
  for (const row of a.eventMap) {
    const { token, event, condition } = row
    requireFact(
      isToken(token) &&
        hash(condition) &&
        /^[1-9]\d{0,25}$/.test(event) &&
        !mapping.has(token) &&
        (!markets.has(condition) || markets.get(condition) === event),
      'EVENT_MAPPING',
    )
    mapping.set(token, event)
    conditions.set(token, condition)
    markets.set(condition, event)
  }
  for (const { token, condition } of a.activity)
    requireFact(!conditions.has(token) || conditions.get(token) === condition, 'EVENT_MAPPING')
  const amounts = new Map<string, bigint>()
  const unknown = new Set<string>(),
    mixed = new Set<string>()
  for (const snap of [opening, closing])
    for (const mark of snap.prices) {
      const event = mapping.get(mark.token),
        value = point(mark.value)
      if (!event || value === null) unknown.add(mark.token)
      else add(amounts, event, value * (snap === opening ? -1n : 1n))
    }
  for (const { entry, receipt } of events) {
    const { tokens, net } = legs(entry)
    if (!tokens.length) continue
    const ids = new Set<string>()
    for (const { token } of tokens) {
      const event = mapping.get(token)
      if (!event) unknown.add(token)
      else ids.add(event)
    }
    if (ids.size !== 1) {
      mixed.add(receipt.tx)
      continue
    }
    let effect = net
    if (
      (entry.type === 'POSITION_IN' || entry.type === 'POSITION_OUT') &&
      entry.transfer?.classification !== 'consideration'
    ) {
      if (entry.transfer?.fairValue === undefined) {
        mixed.add(receipt.tx)
        continue
      }
      effect += (entry.type === 'POSITION_OUT' ? 1n : -1n) * atoms(entry.transfer.fairValue, false)
    }
    add(amounts, ids.values().next().value!, effect)
  }
  if (mixed.size || unknown.size || economic === null)
    return {
      status: 'PARTIAL' as const,
      dominant: false,
      missingTokens: [...unknown].sort(),
      mixedTransactions: [...mixed].sort(),
    }
  let rest = economic
  for (const n of amounts.values()) rest -= n
  const ranked = [...amounts]
    .map(([event, value]) => ({ event, value }))
    .sort((a, b) =>
      abs(a.value) > abs(b.value) ? -1 : abs(a.value) < abs(b.value) ? 1 : a.event < b.event ? -1 : 1,
    )
  const magnitude = ranked.reduce((n, r) => n + abs(r.value), abs(rest))
  const dominant = magnitude > 0n && !!ranked.length && abs(ranked[0].value) * 10n >= magnitude * 9n
  return { status: 'ATTRIBUTED' as const, dominant, ranked, magnitude, unassignedCash: rest }
}
