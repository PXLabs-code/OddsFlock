import { readFileSync } from 'node:fs'
import { add, atoms, differences, fixed, hash, requireFact } from '@/features/reconciliation/amount'
import {
  candidates,
  decodeEvents,
  proposeTrades,
  type Contract,
  type EventFields,
} from '@/features/reconciliation/polygon'
import { digest } from './pages'
import { incident } from './xtx'

type Excerpt = {
  url: string
  at: string
  tx: string
  positionInBlock: number
  displayBlock: number | null
  logs: EventFields[]
}
// Numeric event data from public Explorer pages. This deliberately cannot
// produce a Receipt, Review, balance, PnL, or incident gate pass.
export function inspectExplorer() {
  const bytes = readFileSync(new URL('../../tests/fixtures/xtx-explorer.json', import.meta.url))
  const { wallet, samples, scope, complete, chainId, blockHash } = JSON.parse(bytes.toString())
  requireFact(
    scope === 'OFF_WINDOW_EXPLORER_EXCERPT' &&
      chainId === incident.chainId &&
      wallet === incident.wallet &&
      complete === false &&
      blockHash === null &&
      Array.isArray(samples),
    'EXCERPT_SCOPE',
  )
  const registry = Object.entries(candidates).map(([k, address]) => ({
    kind: k as Contract['kind'],
    address,
  }))
  const rows = samples.map((s: Excerpt) => {
    requireFact(
      s.url === 'https://polygonscan.com/tx/' + hash(s.tx) && Date.parse(s.at) < incident.start * 1000,
      'NOT_PRIOR_SAMPLE',
    )
    const { actions, transfers, orders, unsupported } = decodeEvents(s.logs, registry)
    const proposals = proposeTrades({ orders, evidence: s.url }, wallet)
    const fromLogs = new Map<string, bigint>(),
      fromFills = new Map<string, bigint>()
    for (const m of transfers) {
      if (m.from === wallet) add(fromLogs, m.asset, -atoms(m.quantity))
      if (m.to === wallet) add(fromLogs, m.asset, atoms(m.quantity))
    }
    for (const e of proposals) for (const l of e.legs) add(fromFills, l.asset, atoms(l.delta))
    const fills = orders.filter((o) => o.maker === wallet)
    return {
      url: s.url,
      at: s.at,
      displayBlock: s.displayBlock,
      positionInBlock: s.positionInBlock,
      logs: s.logs.length,
      unsupported,
      orders: orders.length,
      actions: actions.map((a) => a.event),
      walletFills: fills.map((o) => ({
        contract: o.contract,
        logIndex: o.logIndex,
        order: o.orderHash,
        token: o.token,
        side: o.side,
        shares: fixed(atoms(o.quantity)),
        gross: fixed(atoms(o.gross)),
        fee: fixed(atoms(o.fee)),
      })),
      observedMovements: Object.fromEntries([...fromLogs].map(([asset, value]) => [asset, fixed(value)])),
      differences: differences(fromFills, fromLogs),
    }
  })
  return { scope, wallet, sha256: digest(bytes), complete, rows, verified: false, incidentCredit: 0 }
}
