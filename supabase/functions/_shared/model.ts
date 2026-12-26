export type Lang = 'zh' | 'en'
export type Pair = [string, string]
export const categories = {
  politics: ['政治', 'Politics'],
  sports: ['体育', 'Sports'],
  crypto: ['加密货币', 'Crypto'],
  tech: ['科技', 'Tech'],
  ai: ['AI', 'AI'],
  entertainment: ['娱乐', 'Culture'],
  economy: ['经济', 'Economy'],
  world: ['国际新闻', 'World'],
} satisfies Record<string, Pair>
export type Category = keyof typeof categories
export type Side = 'YES' | 'NO'
export const DAY = 86400000
export const MINUTE = 60000
// One share is 10,000 lots. One lot at a price of one cent costs one microcredit.
export const LOT = 10000
export const UNIT = 1000000
export const START = 10000 * UNIT
export type Outcome = { name: Pair; price: number }
export type Definition = {
  title: Pair
  image: string
  category: Category
  ends: number
  rules: Pair
  outcomes: Outcome[]
}
export type Market = Definition & {
  id: string
  created: number
  anchor: number
  delta: number
  volume: number
  liquidity: number
  heat: number
  pausedAt?: number
  result?: number
  resolvedAt?: number
  custom?: boolean
  traded?: boolean
}
export type Position = {
  user: string
  market: string
  option: number
  side: Side
  lots: number
  cost: number
}
export type Entry = Position & {
  id: string
  time: number
  type: 'buy' | 'sell' | 'settle'
  price: number
  amount: number
  realized: number
  balance: number
}
export type User = {
  id: string
  name: string
  joined: number
  balance: number
  favorites: string[]
  seen: number
  blocked: boolean
}
export type Message = {
  id: string
  user: string
  name: string
  market: string
  body: string
  time: number
}
export type State = {
  markets: Market[]
  users: User[]
  positions: Position[]
  entries: Entry[]
  comments: Message[]
  requests: string[]
}
export type Order = {
  type: 'buy' | 'sell'
  market: string
  option: number
  side: Side
  price: number
  quantity: number
}
export type Action =
  | Order
  | { type: 'favorite'; market: string }
  | { type: 'comment'; market: string; body: string }
  | { type: 'create'; data: Definition }
  | { type: 'edit'; market: string; data: Definition }
  | { type: 'pause'; market: string; pause: boolean }
  | { type: 'settle'; market: string; result: number }
  | { type: 'block'; user: string; blocked: boolean }
  | { type: 'seen' }
export type Command = { key: string; action: Action }
export type Actor = { id: string; name: string; admin: boolean }
export type Row = { user: string; name: string; gains: number[]; volume: number }
export type View = Omit<State, 'requests'> & {
  me: User
  admin: boolean
  ranks: Row[]
  feed: Pick<Entry, 'id' | 'market' | 'side' | 'option' | 'price' | 'lots' | 'time' | 'type'>[]
  serverTime: number
}
export const tPair = (p: Pair, l: Lang) => p[l === 'zh' ? 0 : 1]
export function status(m: Market, now: number) {
  return m.result !== undefined
    ? 'settled'
    : m.ends <= now
      ? 'closed'
      : m.pausedAt !== undefined
        ? 'paused'
        : 'open'
}
export function seedFor(s: string) {
  let v = 1
  for (const ch of s) v = Math.imul(v ^ ch.charCodeAt(0), 16777619)
  return v >>> 0
}
export function random(seed: number) {
  let x = seed | 0
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d)
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b)
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296
}
function curve(x: number, seed: number) {
  const n = Math.floor(x),
    progress = x - n
  return random(n + seed) * (1 - progress) + random(n + 1 + seed) * progress - 0.5
}
const scales = [1, 3, 9, 26, 73, 171, 400, 1440, 3600, 10000, 30000]
const amplitude = [0.8, 1, 1.4, 1.6, 2.5, 3.2, 4.2, 10, 14, 20, 27]
function noise(minutes: number, seed: number) {
  return scales.reduce((s, scale, i) => s + curve(minutes / scale, seed + i * 733) * amplitude[i], 0)
}
// A deterministic, anchored path. A new quote never depends on a user's order size.
function walk(m: Market, at: number) {
  const seed = seedFor(m.id),
    dx = Math.floor((at - m.anchor) / MINUTE)
  if (dx === 0) return 0
  const n0 = noise(0, seed)
  const blend = Math.min(1, Math.max(0, -dx / 1440))
  const correction = -m.delta - (noise(-1440, seed) - n0)
  return noise(dx, seed) - n0 + correction * blend
}
export function quote(m: Market, option: number, time: number, side: Side = 'YES') {
  if (m.result !== undefined && time >= m.resolvedAt!) {
    const wins = m.result === option
    return wins === (side === 'YES') ? 100 : 0
  }
  const at = Math.max(m.created, Math.min(time, m.ends, m.pausedAt ?? Infinity))
  const p = m.outcomes[option].price,
    count = m.outcomes.length
  let change = Math.round(walk(m, at))
  if (count > 1) {
    // Transfer full cents between outcomes, preserving their combined 100¢.
    const base = m.outcomes[0].price,
      others = m.outcomes.slice(1)
    change = Math.max(1 - base, Math.min(change, 100 - base - others.length))
    let left = change,
      otherDelta = 0
    for (let j = 1; j < count; j++) {
      const piece = Math.min(m.outcomes[j].price - 1, Math.round(left / (count - j)))
      if (option === j) otherDelta = -piece
      left -= piece
    }
    // Carry any unallocated positive change back to the first option.
    change = option === 0 ? change - left : otherDelta
  }
  const yes = Math.max(1, Math.min(99, p + change))
  return side === 'YES' ? yes : 100 - yes
}
export const same = (p: Position, user: string, market: string, option: number, side: Side) =>
  p.user === user && p.market === market && p.option === option && p.side === side
export function fill(order: Order) {
  const lots = order.type === 'buy' ? Math.floor(order.quantity / order.price) : order.quantity
  return { lots, amount: lots * order.price }
}
export function stockValue(p: Position, m: Market, now: number) {
  return p.lots * quote(m, p.option, now, p.side)
}
export function periodStarts(now: number) {
  const d = new Date(now)
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  return [day, day - ((d.getUTCDay() + 6) % 7) * DAY, Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), 0]
}
