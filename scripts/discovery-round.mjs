// One invocation only. No URLs, credentials, durable state or recurring timers.
// Independent sources can progress in parallel, each with just one request in flight.
import timers from 'node:timers/promises'

const windows = {
  wallet: ['month', 'day', 'week', 'all'],
  agent: ['30d', '7d', '90d', '1y'],
}

export function retryMs(header, now) {
  if (!header) return 0
  const value = header.trim()
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : 0
}

const minute = 60000
const hour = 60 * minute
const walletBudget = 45 * minute
const tradeBudget = 8 * minute

// Only the full scheduled job opts into the longer budget. A task can launch
// several minutes early. Wait out the wallet grace period before the first GET.
export function hourlyBudget(start = Date.now()) {
  const boundary = Math.floor(start / hour) * hour
  return {
    start,
    deadline: Math.min(start + walletBudget + tradeBudget, boundary + hour),
    resume: { wallet: Math.max(start, boundary + 4 * minute + 5000), agent: start },
  }
}

function limits(source, trades, start, hourly) {
  const wallet = source === 'wallet'
  if (!hourly) {
    const duration = wallet ? 660000 : 105000
    return { deadline: start + duration, cap: duration / 1500, pace: 1500 }
  }
  if (trades) return { deadline: Math.min(hourly.deadline, start + tradeBudget), cap: 320, pace: 1500 }
  return {
    deadline: Math.min(hourly.deadline, hourly.start + (wallet ? walletBudget : 5 * minute)),
    cap: wallet ? 300 : 70,
    pace: wallet ? 8000 : 3000,
  }
}

// The observer returns a diagnostic enum and, only after validation, a
// fresh public snapshot. A stale response never contributes a roster.
async function drain(source, items, trades, observe, options) {
  const {
    once = false,
    now = Date.now,
    wait = (ms) => timers.setTimeout(ms),
    stopped = neverStopped,
  } = options
  const hourly = !once && options.hourly
  const start = now()
  const { deadline, cap, pace } = limits(source, trades, start, hourly)
  const states = items.map((item) => ({
    ...item,
    after: start,
    attempts: 0,
    failures: 0,
    throttles: 0,
    stale: 0,
    status: 'NOT_STARTED',
    done: false,
    board: undefined,
  }))
  let cooldown = hourly ? hourly.resume[source] : start,
    consecutiveLimits = 0,
    spacing = pace,
    spent = 0
  for (;;) {
    // Limit outstanding detail refreshes. A cold pass through 84 addresses
    // before checking the first page again would exceed its 120-second TTL.
    const active = states.filter((s) => !s.done).slice(0, trades ? 6 : states.length)
    if (!active.length || spent >= cap || stopped()) break
    const next = Math.max(cooldown, Math.min(...active.map((s) => s.after)))
    const at = now()
    if (at >= deadline || next >= deadline || at < start) break
    if (next > at) await wait(next - at)
    let ready = now()
    // Timer precision and the wall clock can differ by a millisecond. Do
    // not issue an early request or abandon a long run for a short wake-up.
    if (ready > at && ready < next && !stopped()) {
      await wait(next - ready + 1)
      ready = now()
    }
    if (ready < next || ready >= deadline || stopped()) break
    // Prefer untouched periods. Then choose the oldest outstanding retry.
    const item = active
      .filter((s) => s.after <= ready)
      .sort((a, b) => a.attempts - b.attempts || a.after - b.after)[0]
    if (!item) break
    if (trades && ready >= item.expires) {
      item.status = 'STALE'
      item.done = true
      continue
    }
    item.attempts++
    spent++
    const result = await observe(item.params, Math.min(15000, deadline - ready))
    const end = now()
    // A limit can outlast the board phase. Carry it into the trade phase,
    // including when the response arrives right at the deadline.
    if (hourly && result.status === 'THROTTLED') {
      item.throttles++
      consecutiveLimits++
      const delay = Math.max(result.retry || 0, Math.min(120000, 15000 * 2 ** (consecutiveLimits - 1)))
      cooldown = consecutiveLimits >= 8 ? hourly.deadline : end + delay
      hourly.resume[source] = cooldown
      if (!trades && source === 'wallet') spacing = Math.min(12000, spacing + 2000)
    } else if (result.status === 'PENDING' || result.status === 'READY') {
      consecutiveLimits = 0
      spacing = Math.max(pace, spacing - 250)
    }
    if (end > deadline || end < ready || (hourly && end === deadline)) {
      item.status = 'TIME_LIMIT'
      break
    }
    item.status = result.status
    if (trades && item.attempts >= 17) item.done = true
    if (result.status === 'READY') {
      if (!trades) item.board = result.board
      else cooldown = end + 450
      item.done = true
      continue
    }
    // Worker leases can succeed after several shared 429s. These deferrals
    // don't spend a period's ordinary transport-failure allowance.
    if (hourly && result.status === 'THROTTLED') {
      item.after = cooldown
      continue
    }
    if (hourly && result.status === 'STALE') {
      item.after = end + Math.max(result.retry || 0, Math.min(120000, 15000 * 2 ** item.stale++))
      if (item.stale >= 5) item.done = true
      continue
    }
    const pending = result.status === 'PENDING'
    if (!pending) item.failures++
    const delay = Math.max(result.retry || 0, pending ? spacing : 1000 * 3 ** item.failures)
    item.after = end + delay
    // A rate limit applies to the upstream, not just this window. Even
    // --once must never probe a sibling during a shared cooldown.
    if (result.status === 'THROTTLED') cooldown = once || item.failures >= 3 ? deadline : item.after
    else if (pending) cooldown = end + spacing
    item.done =
      item.done ||
      once ||
      item.failures >= 3 ||
      item.after >= deadline ||
      result.status === 'REJECTED' ||
      result.status === 'DENIED'
  }
  const limited = hourly ? hourly.resume[source] >= deadline : cooldown >= deadline
  for (const item of states)
    if (item.status === 'NOT_STARTED')
      item.status = stopped() ? 'STOPPED' : limited ? 'THROTTLED' : 'TIME_LIMIT'
  return states
}

export async function warmFeed(source, observe, options = {}) {
  if (!Object.hasOwn(windows, source)) throw Error('BAD_SOURCE')
  const items = windows[source].map((window) => ({ params: { action: 'board', source, window } }))
  const states = await drain(source, items, false, observe, options)
  return states.map(({ params, status, attempts, board, throttles }) => ({
    source,
    window: params.window,
    status,
    attempts,
    board,
    ...(options.hourly ? { throttles } : {}),
  }))
}

export async function warmTrades(source, results, observe, options) {
  if (!Object.hasOwn(windows, source) || !options.hourly || options.once) throw Error('BAD_TRADE_SCOPE')
  const queue = new Map()
  const now = (options.now ?? Date.now)()
  for (const row of results) {
    if (row.source !== source || row.status !== 'READY') continue
    const { at, profitRows, rows } = row.board
    const expires =
      source === 'wallet'
        ? Math.floor(at / 3600) * hour + hour + 4 * minute
        : (Math.floor(at) + 5400) * 1000
    if (expires <= now) continue
    for (const { address } of (profitRows ?? rows).slice(0, source === 'wallet' ? 21 : 7))
      queue.set(address, Math.max(queue.get(address) ?? 0, expires))
  }
  const items = [...queue].map(([address, expires]) => ({
    params: { action: 'trades', source, address },
    expires,
  }))
  const states = await drain(source, items, true, observe, options)
  return {
    source,
    planned: states.length,
    completed: states.filter((s) => s.status === 'READY').length,
    throttled: states.some((s) => s.status === 'THROTTLED'),
    throttles: states.reduce((n, s) => n + s.throttles, 0),
    attempts: states.reduce((n, s) => n + s.attempts, 0),
  }
}

function neverStopped() {
  return false
}
