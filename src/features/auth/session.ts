import type { Database } from '@/database/store'
import { seconds } from '@/services/cache/store'

const encoder = new TextEncoder()
export const tag = async (value: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('')
export function result(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: {
      'Cache-Control': 'private,no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
export const error = (message: string, status = 400) => result({ error: message }, status)

export const cookie = '__Host-oddsflock'
export const lifetime = 7 * 86400

export function withCookie(response: Response, token: string, maxAge = lifetime) {
  response.headers.set(
    'Set-Cookie',
    cookie + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + (token ? maxAge : 0),
  )
  return response
}

export function normalize(raw: unknown) {
  if (typeof raw !== 'string') return ''
  const email = raw.trim().toLowerCase()
  const parts = email.split('@')
  if (
    parts.length !== 2 ||
    email.length > 254 ||
    parts[0].length > 64 ||
    !/^[a-z0-9_%+.'!-]+$/.test(parts[0]) ||
    parts[0].startsWith('.') ||
    parts[0].endsWith('.') ||
    parts[0].includes('..')
  )
    return ''
  const labels = parts[1].split('.')
  return labels.length >= 2 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ? email
    : ''
}

export async function limit(db: Database, key: string, maximum: number, window: number) {
  const at = seconds()
  const seen = await db
    .prepare(
      `INSERT INTO paper_mail_limits(bucket,hits,expires) VALUES(?,1,?)
 ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN expires<=? THEN 1 ELSE hits+1 END,
 expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END WHERE expires<=? OR hits<? RETURNING hits`,
    )
    .bind(key, at + window, at, at, at, maximum)
    .first()
  return !!seen
}
