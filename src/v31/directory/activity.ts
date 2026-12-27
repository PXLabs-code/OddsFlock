import type { WalletDatabase } from '../../web3/auth/store'
import { ServiceError } from '../../agents/protocol'

export type Channel = 'v3' | 'mcp' | 'directory' | 'legacy'
export type Traffic = {
  requests: number
  succeeded: number
  clientErrors: number
  serverErrors: number
  rateLimited: number
  durationMs: number
}
export type TrafficPoint = Traffic & { day: number }
export type TrafficSnapshot = {
  available: boolean
  asOf: number
  from: number
  note: string
  totals: Traffic
  days: TrafficPoint[]
  channels: Array<Traffic & { channel: Channel }>
}
const zero = (): Traffic => ({
  requests: 0,
  succeeded: 0,
  clientErrors: 0,
  serverErrors: 0,
  rateLimited: 0,
  durationMs: 0,
})
const note =
  'Observed HTTP responses only, including internal checks. Not unique agents, uptime, successful tool calls or trades. No traffic does not establish an outage.'
export async function countHttp(db: WalletDatabase, channel: Channel, status: number, start: number) {
  const stop = Date.now()
  const hour = Math.floor(stop / 3600000) * 3600
  // This path records just one time bucket, channel and status per HTTP response.
  // It never reads the request, headers, wallet data, MCP arguments or tool result.
  const statements = [
    db
      .prepare(
        `INSERT INTO v31_activity(hour,channel,requests,succeeded,client_errors,server_errors,rate_limited,duration_ms)
   VALUES(?,?,1,?,?,?,?,?) ON CONFLICT(hour,channel) DO UPDATE SET
    requests=requests+1, succeeded=succeeded+excluded.succeeded,
    client_errors=client_errors+excluded.client_errors,server_errors=server_errors+excluded.server_errors,
    rate_limited=rate_limited+excluded.rate_limited,duration_ms=duration_ms+excluded.duration_ms`,
      )
      .bind(
        hour,
        channel,
        Number(status >= 200 && status < 300),
        Number(status >= 400 && status < 500),
        Number(status >= 500),
        Number(status === 429),
        Math.min(300000, Math.max(0, Math.floor(stop - start))),
      ),
  ]
  if (stop % 128 === 0)
    statements.push(db.prepare('DELETE FROM v31_activity WHERE hour<?').bind(hour - 32 * 86400))
  await db.batch(statements)
}
const sum = `SUM(requests) AS requests,SUM(succeeded) AS succeeded,SUM(client_errors) AS clientErrors,
 SUM(server_errors) AS serverErrors,SUM(rate_limited) AS rateLimited,SUM(duration_ms) AS durationMs`
export async function activity(db?: WalletDatabase): Promise<TrafficSnapshot> {
  const asOf = Math.floor(Date.now() / 1000)
  const from = Math.floor(asOf / 86400) * 86400 - 29 * 86400
  const totals = zero()
  if (!db) return { available: false, asOf, from, note, totals, days: [], channels: [] }
  try {
    const { results } = await db
      .prepare(
        `SELECT channel,CAST(hour/86400 AS INTEGER)*86400 AS day,${sum} FROM v31_activity
     WHERE hour BETWEEN ? AND ? GROUP BY channel,day ORDER BY day,channel`,
      )
      .bind(from, asOf)
      .all<TrafficPoint & { channel: Channel }>()
    const days = new Map<number, TrafficPoint>()
    const channels = new Map<Channel, Traffic & { channel: Channel }>()
    for (const row of results) {
      const day = days.get(row.day) ?? { day: row.day, ...zero() }
      const section = channels.get(row.channel) ?? { channel: row.channel, ...zero() }
      for (const k of Object.keys(totals) as (keyof Traffic)[]) {
        day[k] += row[k]
        section[k] += row[k]
        totals[k] += row[k]
      }
      days.set(row.day, day)
      channels.set(row.channel, section)
    }
    return {
      available: true,
      asOf,
      from,
      note,
      totals,
      days: [...days.values()],
      channels: [...channels.values()],
    }
  } catch {
    throw new ServiceError('ACTIVITY_UNAVAILABLE', 'HTTP counters are temporarily unavailable.', 503)
  }
}
