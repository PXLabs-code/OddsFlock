// All identifiers are synthetic. Network-dependent modules are intercepted in each test.
import { blankAccount } from '../../src/features/copy-trading/engine.ts'
import { defaults, key, unit } from '../../src/types/model.ts'

export const user = (i) => '0x' + Number(i).toString(16).padStart(40, '0')
export const hash = (i) => '0x' + Number(i).toString(16).padStart(64, '0')
export const target = (i = 1) => ({ name: 'Sample ' + i, source: 'wallet', address: user(i) })
export const rules = { ...defaults('wallet'), capital: 1000, limit: 500, stop: 0, take: 0 }
export const strategy = (i = 1, since = 1) => ({
  target: target(i),
  since,
  checked: since,
  seen: [],
  paused: false,
  bursts: {},
  rules: { ...rules },
})
export const account = (...plans) => ({
  ...blankAccount(),
  capital: rules.capital * unit,
  cash: rules.capital * unit,
  limit: rules.limit * unit,
  plans,
})
export const lot = (plan, asset = '1', count = 50) => ({
  target: key(plan.target),
  asset,
  market: hash(Number(asset)),
  shares: count * unit,
  cost: count * 500000,
  bid: 400000,
  marked: 22,
  title: 'Sample',
  outcome: 'Yes',
})
export const fill = (at, side = 'BUY', asset = '1') => ({
  id: String(at),
  at,
  side,
  token: asset,
  asset,
  condition: hash(Number(asset)),
  title: 'Test',
  outcome: 'Yes',
  price: 500000,
  size: 20 * unit,
  amount: 10 * unit,
  hash: hash(at),
  payout: null,
  mark: 500000,
})
export const depth = (asset_id = '1') => ({
  asset_id,
  timestamp: String(Date.now()),
  bids: [{ size: '10000', price: '0.4' }],
  asks: [{ size: '10000', price: '0.5' }],
})
export const page = (data, next_cursor = null) => ({
  data,
  pagination: { next_cursor, has_more: next_cursor !== null },
})
export const activity = (who, at, side = 'BUY', id = 1) => ({
  type: 'TRADE',
  proxy_wallet: who,
  token_id: String(id),
  timestamp: at,
  side,
  condition_id: hash(id),
  transaction_hash: hash(at),
  title: 'Test',
  outcome: 'Yes',
  price: 0.5,
  size: 20,
  usdc_size: 10,
})
export const position = (who, when, id = 1) => ({
  proxy_wallet: who,
  token_id: String(id),
  avg_price: 0.5,
  total_size: 20,
  last_event_at: when,
  status: 'CLOSED',
  realized_pnl: 3,
  unrealized_pnl: 0,
})
export const history = (who, times, fidelity = '1h', interval = '1w') => ({
  data: {
    interval,
    fidelity,
    proxy_wallet: who,
    points: times.map(([timestamp, realized_pnl, unrealized_pnl = 0]) => ({
      timestamp,
      realized_pnl,
      unrealized_pnl,
    })),
  },
})
export function intercept(t, handler) {
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const value = await handler(new URL(input), init)
    if (value instanceof Response) return value
    if (value === undefined) throw Error('Unexpected mock request')
    return Response.json(value)
  })
}

// A complete 340-buy tape spanning multiple 150-line and 192 KB chunks.
export function historyFeed(url, at) {
  if (url.pathname !== '/v2/activity') return
  const q = url.searchParams
  const offset = Number(q.get('cursor') ?? 0)
  const data = Array.from({ length: 340 }, (_, i) => at - i * 100).filter(
    (when) => when >= Number(q.get('start')) && when <= Number(q.get('end')),
  )
  const pageRows = data.slice(offset, offset + 100).map((when) => ({
    ...activity(q.get('user'), when),
    title: '测'.repeat(300),
    outcome: '试'.repeat(300),
  }))
  return page(pageRows, data.length > offset + 100 ? String(offset + 100) : null)
}
