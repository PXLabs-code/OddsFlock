// Node 22+. A pulse can only wake due simulations, never select a user or set prices.
import { setTimeout as wait } from 'node:timers/promises'
import { taskOrigin } from './task-origin.mjs'
const url = taskOrigin() + '/api/paper-clock/'
async function pulse() {
  for (const delay of [0, 2000, 6000]) {
    if (delay) await wait(delay)
    const r = await fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(25000),
    }).catch(() => null)
    if (r?.status === 204) return
    await r?.body?.cancel()
    if (r && r.status < 500 && r.status !== 429) break
  }
  throw Error('Paper clock unavailable')
}
await pulse()
console.log('Paper clock accepted')
