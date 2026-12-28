import { type Fill, key } from '@/types/model'
import { json } from '@/services/polymarket/source'
import type { Strategy } from '@/features/copy-trading/engine'

// A backlog belongs to one activation and one checkpoint. It is committed
// with the account, never sent to a client or stored in the public cache.
export type Backlog = {
  target: string
  since: number
  checked: number
  until: number
  cursors: string[]
  rows: Fill[]
  inventory?: [string, number][]
}
const maxBytes = 10 * 1024 * 1024
const maxPacked = 950000
export const maxReplayPages = 50

export async function saveBacklog(tape: Backlog) {
  const source = new TextEncoder().encode(JSON.stringify(tape))
  if (source.byteLength > maxBytes) throw Error('DENSE')
  const compressed = new Response(source).body!.pipeThrough(new CompressionStream('gzip'))
  const bytes = new Uint8Array(await new Response(compressed).arrayBuffer())
  if (bytes.length * 4 > maxPacked * 3) throw Error('DENSE')
  const chunks = []
  for (let i = 0; i < bytes.length; i += 8192)
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)))
  return btoa(chunks.join(''))
}

export async function loadBacklog(plan: Strategy): Promise<Backlog> {
  const fresh = (): Backlog => ({
    target: key(plan.target),
    since: plan.since,
    checked: plan.checked,
    until: 0,
    cursors: [],
    rows: [],
  })
  if (!plan.backlog) return fresh()
  try {
    if (plan.backlog.length > maxPacked) throw Error('DENSE')
    const bytes = Uint8Array.from(atob(plan.backlog), (c) => c.charCodeAt(0))
    const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'))
    const { payload } = await json(
      new Response(stream, { headers: { 'Content-Type': 'application/json' } }),
      maxBytes,
    )
    const t = payload as Backlog
    if (
      t.target !== key(plan.target) ||
      t.since !== plan.since ||
      t.checked !== plan.checked ||
      !Number.isSafeInteger(t.until) ||
      t.until < t.checked ||
      !t.cursors?.length ||
      t.cursors.length >= maxReplayPages ||
      !Array.isArray(t.rows) ||
      t.rows.length > maxReplayPages * 100
    )
      return fresh()
    return t
  } catch {
    // Restart at the last committed checkpoint if an interrupted stage
    // cannot be decoded. No partially processed signal is ever applied.
    return fresh()
  }
}
