// Node 22+. No account selection, user session, price, cutoff or credentials.
// Run once (default), for a bounded observation window, or as the existing
// always-on Compose service. A slow pulse never stacks up catch-up requests.
import { setTimeout as wait } from 'node:timers/promises'
import { taskOrigin } from './task-origin.mjs'

const url = taskOrigin() + '/api/paper-clock/'
const args = process.argv.slice(2)
const once = !args.length
const continuous = args.length === 1 && args[0] === '--serve'
const windowed =
  args.length === 2 &&
  args[0] === '--run-for' &&
  /^[1-9]\d{0,4}$/.test(args[1]) &&
  Number(args[1]) <= 86400
if (!once && !continuous && !windowed)
  throw Error('Usage: node scripts/paper-clock.mjs [--serve | --run-for seconds]')
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error('TLS verification required')

const interval = 5000
const until = windowed ? performance.now() + Number(args[1]) * 1000 : Infinity
const log = (event, data) => console.log(JSON.stringify({ event, at: Date.now(), ...data }))
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
let attempts = 0,
  failures = 0,
  missed = 0,
  consecutive = 0
const stop = new AbortController()
const shutdown = () => stop.abort()
function retryAfter(header) {
  if (!header) return 0
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  // Refuse unusable Retry-After instructions, never retry earlier than requested.
  return Number.isFinite(ms) && ms <= 86400000 ? Math.max(0, ms) : Infinity
}
async function pulse() {
  const started = performance.now()
  const signal = AbortSignal.timeout(25000)
  const attempt = ++attempts
  log('clock_start', { attempt })
  const response = await fetch(url, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal,
  }).catch(() => null)
  const status = response?.status ?? null
  const id = response?.headers.get('x-oddsflock-pulse')
  const pulseId = uuid.test(id ?? '') ? id : null
  const privateResponse = /\bno-store\b/i.test(response?.headers.get('cache-control') ?? '')
  const ok = status === 204 && privateResponse && !!pulseId
  const reason = ok
    ? null
    : !response
      ? signal.aborted
        ? 'TIMEOUT'
        : 'NETWORK'
      : status !== 204
        ? 'HTTP'
        : !privateResponse
          ? 'CACHE'
          : 'MISSING_ID'
  const retryable = !response || status >= 500 || status === 429
  const retry = retryAfter(response?.headers.get('retry-after'))
  await response?.body?.cancel().catch(() => {})
  const elapsedMs = Math.round(performance.now() - started)
  consecutive = ok ? 0 : consecutive + 1
  if (!ok) failures++
  const skipped = once ? 0 : Math.floor(elapsedMs / interval)
  missed += skipped
  log('clock_result', {
    attempt,
    status,
    pulseId,
    elapsedMs,
    skipped,
    ok,
    reason,
    retryAfterMs: Number.isFinite(retry) ? retry : null,
  })
  if (ok && once) return null
  if ((!ok && (!retryable || !Number.isFinite(retry))) || (once && (attempts >= 3 || retry > 25000)))
    return null
  if (once) return Math.max(attempts === 1 ? 2000 : 6000, retry)
  if (!ok) return Math.max(interval * 2 ** Math.min(5, consecutive - 1), retry)
  return (skipped + 1) * interval - elapsedMs
}
try {
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  while (!stop.signal.aborted && performance.now() < until) {
    const delay = await pulse()
    if (delay === null || delay >= until - performance.now()) break
    await wait(delay, undefined, { signal: stop.signal }).catch((err) => {
      if (!stop.signal.aborted) throw err
    })
  }
  log('clock_end', { attempts, failures, missed, consecutive, interrupted: stop.signal.aborted })
  if (!attempts || consecutive || stop.signal.aborted) process.exitCode = 1
} finally {
  process.off('SIGTERM', shutdown)
  process.off('SIGINT', shutdown)
}
