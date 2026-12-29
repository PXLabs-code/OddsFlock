// Pure scheduling for one invocation, no URLs, persistence or timers installed.
// Both upstreams may advance independently. Serialize a single upstream,
// with at most one request per period per round, even on a cold start.
import { setTimeout as pause } from 'node:timers/promises'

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

// The observer returns a diagnostic enum and, only after validation, a
// fresh public board. Never treat HTTP 200 or a pending generation as ready.
export async function warmFeed(
  source,
  observe,
  { once = false, now = Date.now, wait = (ms) => pause(ms), stopped = neverStopped } = {},
) {
  if (!Object.hasOwn(windows, source)) throw Error('BAD_SOURCE')
  const start = now()
  const duration = source === 'wallet' ? 660000 : 105000
  const cap = Math.ceil(duration / 1500)
  const deadline = start + duration
  const states = windows[source].map((window) => ({
    source,
    window,
    after: start,
    attempts: 0,
    failures: 0,
    status: 'NOT_STARTED',
    done: false,
    board: undefined,
  }))
  let cooldown = start,
    spent = 0
  for (;;) {
    const active = states.filter((s) => !s.done)
    if (!active.length || spent >= cap || stopped()) break
    const next = Math.max(cooldown, Math.min(...active.map((s) => s.after)))
    const at = now()
    if (at >= deadline || next >= deadline || at < start) break
    if (next > at) await wait(next - at)
    const ready = now()
    if (ready < next || ready >= deadline || stopped()) break
    // Prefer untouched periods. Then choose the oldest outstanding retry.
    const item = active
      .filter((s) => s.after <= ready)
      .sort((a, b) => a.attempts - b.attempts || a.after - b.after)[0]
    if (!item) break
    item.attempts++
    spent++
    const result = await observe(
      { action: 'board', source, window: item.window },
      Math.min(15000, deadline - ready),
    )
    const end = now()
    if (end > deadline || end < ready) {
      item.status = 'TIME_LIMIT'
      break
    }
    item.status = result.status
    if (result.status === 'READY') {
      item.board = result.board
      item.done = true
      continue
    }
    const pending = result.status === 'PENDING'
    if (!pending) item.failures++
    const delay = Math.max(result.retry || 0, pending ? 1500 : 1000 * 3 ** item.failures)
    item.after = end + delay
    // A rate limit applies to the upstream, not just this window. Even
    // --once must never probe a sibling during a shared cooldown.
    if (result.status === 'THROTTLED') cooldown = once || item.failures >= 3 ? deadline : item.after
    else if (pending) cooldown = end + 1500
    item.done =
      once ||
      item.failures >= 3 ||
      item.after >= deadline ||
      result.status === 'REJECTED' ||
      result.status === 'DENIED'
  }
  return states.map(({ source, window, status, attempts, board }) => ({
    source,
    window,
    status:
      status === 'NOT_STARTED'
        ? stopped()
          ? 'STOPPED'
          : cooldown >= deadline
            ? 'THROTTLED'
            : 'TIME_LIMIT'
        : status,
    attempts,
    board,
  }))
}

function neverStopped() {
  return false
}
