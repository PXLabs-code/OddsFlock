import { createHash } from 'node:crypto'
import {
  address,
  atoms,
  canonical,
  decimal,
  hash,
  integer,
  requireFact,
} from '@/features/reconciliation/amount'
import { isToken, type BuyObservation } from '@/features/reconciliation/model'
import { observationKey } from '@/features/reconciliation/transactions'

export const digest = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
export type Window = { wallet: string; start: number; end: number }
export type Direction = 'ASC' | 'DESC'
export type Page = { cursor: string | null; raw: string; ref: string }
export function validateWindow(w: Window) {
  address(w.wallet)
  integer(w.start)
  integer(w.end, w.start + 1)
}
// Keep financial number tokens distinct from quoted strings in public captures.
class PublishedNumber {
  constructor(readonly raw: string) {}
}

// JSON.parse by itself lets the last member silently replace an earlier
// amount, cursor, or wallet. In a syntactically valid document the number of
// colons outside strings equals the number of object members. Compare it
// with the reviver count after parsing, including escaped key aliases.
function decodeJson(body: string, mode: 'manifest' | 'lossless' | 'published'): unknown {
  let members = -1 // the reviver is called once for a wrapper around the root
  const result = JSON.parse(
    body,
    function (this: unknown, key: string, value: unknown, ctx?: { source?: string }) {
      if (!Array.isArray(this)) members++
      if (typeof value !== 'number') return value
      requireFact(ctx?.source, 'LOSSLESS_PARSER_REQUIRED')
      if (mode === 'published' && (key === 'price' || key === 'size' || key === 'usdc_size'))
        return new PublishedNumber(ctx.source)
      if (mode !== 'manifest') return ctx.source
      // Local manifests use integers for indices, times and heights. Financial
      // values must remain canonical decimal strings and never pass through JS.
      requireFact(Number.isSafeInteger(value) && ctx.source === String(value), 'MANIFEST_INTEGER')
      return value
    },
  )
  let quoted = false
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i)
    if (ch === 34) quoted = !quoted
    else if (quoted && ch === 92) i++
    else if (!quoted && ch === 58) members--
  }
  requireFact(members === 0, 'DUPLICATE_JSON_KEY')
  return result
}
export const lossless = (body: string) => decodeJson(body, 'lossless')
export const manifestJson = (body: string) => decodeJson(body, 'manifest')
export function object(v: unknown) {
  requireFact(v && typeof v === 'object' && !Array.isArray(v), 'OBJECT_REQUIRED')
  return v as Record<string, unknown>
}
export function field(v: unknown) {
  requireFact(typeof v === 'string' && v.length > 0 && v.length <= 4096, 'FIELD_CHANGE')
  return v
}
export function natural(v: unknown) {
  const value = field(v)
  requireFact(/^(0|[1-9]\d{0,15})$/.test(value), 'INTEGER_FIELD')
  return integer(Number(value))
}
// Shift the decimal point in the original JSON token. Never pass its
// significand through a float, even for values that round to a valid atom.
function publishedDecimal(value: unknown, typeError = 'LEGACY_PAGE_SHAPE') {
  requireFact(value instanceof PublishedNumber, typeError)
  const raw = value.raw
  requireFact(raw.length <= 100, 'INVALID_DECIMAL')
  if (!/[eE]/.test(raw)) return raw
  const parts = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(raw)
  requireFact(parts, 'INVALID_DECIMAL')
  const [, sign, whole, fraction = '', exponent] = parts
  const shift = Number(exponent)
  requireFact(Math.abs(shift) <= 100, 'INVALID_DECIMAL')
  const digits = whole + fraction
  const point = whole.length + shift
  const expanded =
    point <= 0
      ? '0.' + '0'.repeat(-point) + digits
      : point >= digits.length
        ? digits.padEnd(point, '0')
        : digits.slice(0, point) + '.' + digits.slice(point)
  return sign + expanded.replace(/^0+(?=\d)/, '')
}

// Data v2 can publish a price with more than six fractional digits. Keep it
// out of BuyObservation until the strict ledger conversion below succeeds.
export type PublishedTrade = Omit<BuyObservation, 'price'> & { priceDecimal: string }
export function publishedPage(raw: string, w: Window, limit = 500, side?: 'BUY' | 'SELL') {
  return activityPage(raw, w, limit, side, 'published')
}
// The long-window recapture can retain the short identifier also observed
// by tradePage. It is opaque evidence, never a bytes32 condition or ledger key.
export function captureBuyPage(raw: string, w: Window, limit: number) {
  return activityPage(raw, w, limit, 'BUY', 'capture')
}
function activityPage(
  raw: string,
  w: Window,
  limit: number,
  side: 'BUY' | 'SELL' | undefined,
  mode: 'published' | 'lossless' | 'capture',
) {
  validateWindow(w)
  const body = object(decodeJson(raw, mode === 'capture' ? 'published' : mode)),
    page = object(body.pagination)
  const decimalToken = mode === 'lossless' ? field : publishedDecimal
  const next = page.next_cursor === null ? null : field(page.next_cursor)
  const max = page.limit === undefined ? limit : natural(page.limit)
  requireFact(
    Array.isArray(body.data) &&
      body.data.length <= max &&
      max > 0 &&
      max <= limit &&
      page.has_more === !!next &&
      (!next || body.data.length > 0),
    'PAGE_SHAPE',
  )
  const rows = body.data.map((v): PublishedTrade => {
    const r = object(v)
    const at = natural(r.timestamp)
    const token = field(r.token_id)
    const tx = hash(field(r.transaction_hash).toLowerCase())
    const id = field(r.condition_id).toLowerCase()
    const condition = mode === 'capture' && /^0x03[0-9a-f]{60}$/.test(id) ? id : hash(id)
    const quantity = decimal(decimalToken(r.size)),
      price = decimalToken(r.price)
    requireFact(price.length <= 100 && /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(price), 'INVALID_DECIMAL')
    const amount =
      r.usdc_size == null ? null : decimal(decimalToken(r.usdc_size, 'LEGACY_VALUE_MISMATCH'))
    requireFact(
      address(field(r.proxy_wallet).toLowerCase()) === w.wallet &&
        r.type === 'TRADE' &&
        (r.side === 'BUY' || r.side === 'SELL') &&
        (!side || r.side === side) &&
        isToken(token) &&
        atoms(token, false) > 0n &&
        quantity > 0n &&
        (amount === null || amount >= 0n),
      'ACTIVITY_SCHEMA',
    )
    requireFact(at > w.start && at <= w.end, 'OUT_OF_PERIOD')
    return {
      tx,
      token,
      condition,
      at,
      side: r.side,
      quantity: String(quantity),
      priceDecimal: price.includes('.') ? price.replace(/0+$/, '').replace(/\.$/, '') : price,
      amount: amount === null ? null : String(amount),
    }
  })
  return { rows, next }
}
export function decodePage(raw: string, w: Window, limit = 500, side?: 'BUY' | 'SELL') {
  // Historical ledger evidence still uses the original fixed-point decoder.
  const page = activityPage(raw, w, limit, side, 'lossless')
  const rows = page.rows.map(({ priceDecimal, ...row }): BuyObservation => ({
    ...row,
    price: String(decimal(priceDecimal)),
  }))
  return { rows, next: page.next }
}

export function walk(pages: Page[], w: Window, direction: Direction, limit = 500, side?: 'BUY' | 'SELL') {
  let next: string | null = null,
    previous = direction === 'ASC' ? w.start : w.end,
    done = false,
    retries = 0
  const seen = new Map<string | null, string>()
  const rows: BuyObservation[] = []
  const refs: string[] = []
  const locations: { ref: string; index: number }[] = []
  for (const page of pages) {
    requireFact(page.ref, 'PAGE_SOURCE')
    const checksum = digest(page.raw)
    if (seen.has(page.cursor)) {
      requireFact(seen.get(page.cursor) === checksum, 'CHANGED_PAGE')
      retries++
      continue
    }
    requireFact(!done && page.cursor === next, 'CURSOR_GAP')
    seen.set(page.cursor, checksum)
    const result = decodePage(page.raw, w, limit, side)
    next = result.next
    requireFact(!next || !seen.has(next), 'CURSOR_CYCLE')
    requireFact(result.rows.length || seen.size === 1, 'EMPTY_TAIL')
    for (const [index, row] of result.rows.entries()) {
      requireFact(direction === 'ASC' ? row.at >= previous : row.at <= previous, 'DIRECTION_VIOLATION')
      previous = row.at
      rows.push(row)
      locations.push({ ref: page.ref, index })
    }
    refs.push(page.ref)
    done = next === null
  }
  requireFact(done, 'PAGE_TRUNCATED')
  return { rows, locations, retries, refs }
}
export function comparePages(desc: Page[], asc: Page[], w: Window, limit = 500, side?: 'BUY' | 'SELL') {
  const left = walk(desc, w, 'DESC', limit, side),
    right = walk(asc, w, 'ASC', limit, side)
  return {
    rows: left.rows,
    locations: left.locations,
    retries: left.retries + right.retries,
    refs: [...left.refs, ...right.refs],
    ...compareKeys(left.rows.map(observationKey), right.rows.map(observationKey)),
  }
}
export function compareKeys(left: string[], right: string[]) {
  const counts = new Map<string, number>()
  for (const id of left) {
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const collisions = [...counts].filter(([, n]) => n > 1).map(([key, count]) => ({ key, count }))
  for (const id of right) {
    const n = counts.get(id)
    requireFact(n, 'PAGE_MISMATCH')
    if (n === 1) counts.delete(id)
    else counts.set(id, n - 1)
  }
  requireFact(!counts.size, 'PAGE_MISMATCH')
  return {
    collisions,
    enumeration: digest(canonical(left.sort())),
  }
}

// This is a counterfactual of the legacy map. It cannot identify which
// observations were fills, retries or overlapping upstream pages.
export function legacyImpact(rows: BuyObservation[]) {
  const keys = new Map<string, { token: string; count: number; lost: bigint }>()
  let raw = 0n,
    retained = 0n,
    unknown = 0,
    buyCount = 0
  const totalByToken = new Map<string, number>()
  for (const row of rows) {
    if (row.side !== 'BUY') continue
    const key = [row.tx, row.token, row.side, row.at, row.quantity, row.price].join('/')
    const cost = row.amount === null ? null : atoms(row.amount, false)
    if (cost === null) unknown++
    buyCount++
    totalByToken.set(row.token, (totalByToken.get(row.token) ?? 0) + 1)
    raw += cost ?? 0n
    const item = keys.get(key)
    if (item) {
      item.count++
      item.lost += cost ?? 0n
    } else {
      retained += cost ?? 0n
      keys.set(key, { token: row.token, count: 1, lost: 0n })
    }
  }
  const groups = [...keys].filter(([, item]) => item.count > 1)
  const affected = new Set(groups.map(([, r]) => r.token))
  const lost = buyCount - keys.size
  const related = [...affected].reduce((sum, k) => sum + totalByToken.get(k)!, 0)
  return {
    buyCount,
    distinctLegacyKeys: keys.size,
    lost,
    groups: groups.length,
    tokens: affected.size,
    related,
    legacyFlagged: related - lost,
    publicNotional: unknown ? null : raw,
    legacyLostNotional: unknown ? null : raw - retained,
    missingAmounts: unknown,
    collisionKeys: groups,
  }
}
