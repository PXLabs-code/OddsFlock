import { addressOf, check, label } from '@/services/polymarket/fields'
import { toMicro } from '@/lib/metrics'

type Print = { token: string; at: number; side: 'BUY' | 'SELL'; priceMicro: number; sizeMicro: number }
type Trade = Print & {
  reportedAmount?: number
  owner: string
  transaction: string
  condition: string
  title: string
  outcome: string
}
type Page = { rows: Trade[]; next: string | null }
const pageSize = 500
const hash = (value: unknown) => {
  check(typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value))
  return value.toLowerCase()
}
function object(value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

export function tradePage(raw: unknown): Page {
  const { data, pagination } = object(raw)
  check(Array.isArray(data) && data.length <= pageSize)
  const { next_cursor: next, has_more: more } = object(pagination)
  check(
    next === null ||
      (typeof next === 'string' && next.length > 0 && next.length <= 4096 && data.length > 0),
  )
  check(more === undefined || more === !!next)
  const rows = data.map((value): Trade => {
    const t = object(value)
    const { token_id: token, side, timestamp: at, size, price } = t
    check(typeof token === 'string' && /^[1-9][0-9]{0,89}$/.test(token))
    check(typeof at === 'number' && Number.isSafeInteger(at) && at > 0 && at < 253_402_300_800)
    check(typeof size === 'number' && size > 0 && typeof price === 'number' && price >= 0 && price <= 1)
    const sizeMicro = toMicro(size)
    check(sizeMicro > 0)
    check(side === 'BUY' || side === 'SELL')
    return {
      token,
      at,
      side,
      priceMicro: toMicro(price),
      ...(typeof t.usdc_size === 'number' && Number.isFinite(t.usdc_size) && t.usdc_size >= 0
        ? { reportedAmount: toMicro(t.usdc_size) }
        : {}),
      sizeMicro,
      owner: addressOf(t.proxy_wallet),
      transaction: hash(t.transaction_hash),
      // Some observed user rows contain a shorter 0x03… identifier.
      // Retain as unsupported; never pad it or query it as a condition.
      condition:
        typeof t.condition_id === 'string' && /^0x03[0-9a-fA-F]{60}$/.test(t.condition_id)
          ? t.condition_id.toLowerCase()
          : hash(t.condition_id),
      title: label(t.title),
      outcome: label(t.outcome),
    }
  })
  return { rows, next }
}
