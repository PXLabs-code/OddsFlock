import {
  type Actor,
  type State,
  type Command,
  type View,
  type Position,
  type Market,
  type User,
  type Entry,
  type Pair,
  type Definition,
  categories,
  START,
  UNIT,
  quote,
  fill,
  same,
  status,
  stockValue,
  periodStarts,
} from './model.ts'

export const errors = {
  invalid: ['输入不正确，请检查后重试', 'Invalid input. Please check and retry.'],
  funds: ['可用积分不足', 'Not enough credits'],
  holdings: ['卖出份额超过可用持仓', 'Insufficient shares'],
  moved: ['报价已更新，请确认新价格', 'Quote changed. Review the new price.'],
  missing: ['未找到该市场', 'Market not found'],
  closed: ['交易已关闭或暂停', 'Trading is closed or paused'],
  settled: ['该市场已结算', 'Market already resolved'],
  duplicate: ['此请求已处理', 'Request already processed'],
  blocked: ['账户已暂停，请联系管理员', 'Account suspended. Contact an administrator.'],
  admin: ['此操作需要管理员权限', 'Administrator access required'],
  locked: [
    '已有成交，不能更改选项、初始概率或规则',
    'Outcomes, initial quotes and rules are locked after trading',
  ],
  price: [
    '概率须为 1 至 99 的整数，多选项总和须为 100',
    'Enter integer percentages from 1 to 99. Options must sum to 100.',
  ],
  deadline: ['截止时间必须在未来', 'Choose a future closing time'],
  login: ['邮箱或密码不正确', 'Incorrect email or password'],
  exists: ['此邮箱已注册', 'This email is registered'],
  network: ['连接中断，请重试', 'Connection lost. Retry.'],
  storage: ['本地存储不可用或容量不足', 'Storage unavailable or full'],
  confirm: ['请先在邮箱中确认注册', 'Check your email to confirm registration'],
  password: ['密码至少需要 8 位', 'Use at least 8 characters'],
  small: ['金额或份额太小', 'Amount or shares too small'],
  conflict: ['数据已更新，请重试', 'Data changed. Please retry.'],
} satisfies Record<string, Pair>
export function ensure(condition: unknown, code: keyof typeof errors = 'invalid'): asserts condition {
  if (!condition) throw new Error(code)
}
const validPair = (p: Pair, max: number) =>
  Array.isArray(p) &&
  p.length === 2 &&
  p.every((s) => typeof s === 'string' && s.trim().length > 0 && s.length <= max)
function verify(d: Definition, now: number, prev?: Market): Definition {
  ensure(
    d && validPair(d.title, 140) && validPair(d.rules, 1200) && Object.hasOwn(categories, d.category),
  )
  ensure(
    typeof d.image === 'string' &&
      d.image.length <= 250000 &&
      (/^[a-z0-9-]+\.(jpg|png|svg|webp)$/.test(d.image) ||
        /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(d.image)),
  )
  ensure(
    Number.isSafeInteger(d.ends) && d.ends < 8.64e15 && (d.ends > now || d.ends === prev?.ends),
    'deadline',
  )
  const options = d.outcomes
  ensure(Array.isArray(options) && options.length > 0 && options.length <= 8)
  ensure(
    options.every(
      (o) => validPair(o.name, 52) && Number.isInteger(o.price) && o.price > 0 && o.price < 100,
    ) &&
      (options.length === 1 || options.reduce((sum, o) => sum + o.price, 0) === 100),
    'price',
  )
  for (const i of [0, 1])
    ensure(new Set(options.map((o) => o.name[i].trim().toLowerCase())).size === options.length)
  const result = {
    title: d.title,
    rules: d.rules,
    image: d.image,
    category: d.category,
    ends: d.ends,
    outcomes: options.map((o) => ({ name: o.name, price: o.price })),
  }
  if (prev?.traded)
    ensure(
      JSON.stringify(prev.outcomes.map((o) => [o.name, o.price])) ===
        JSON.stringify(result.outcomes.map((o) => [o.name, o.price])) &&
        JSON.stringify(d.rules) === JSON.stringify(prev.rules),
      'locked',
    )
  return result
}
export function register(s: State, a: Actor, now: number): User {
  let u = s.users.find((x) => x.id === a.id)
  if (!u) {
    u = {
      id: a.id,
      name: a.name.trim().slice(0, 30) || 'Trader',
      joined: now,
      balance: START,
      favorites: [],
      seen: 0,
      blocked: false,
    }
    s.users.push(u)
  }
  return u
}
function book(
  s: State,
  u: User,
  p: Position,
  id: string,
  time: number,
  type: Entry['type'],
  price: number,
  lots: number,
) {
  const amount = lots * price
  const cost = type === 'buy' ? amount : lots === p.lots ? p.cost : Math.round(p.cost * (lots / p.lots))
  const realized = type === 'buy' ? 0 : amount - cost
  const sign = type === 'buy' ? 1 : -1
  u.balance -= sign * amount
  p.lots += sign * lots
  p.cost += sign * cost
  ensure(
    Number.isSafeInteger(u.balance) &&
      u.balance >= 0 &&
      Number.isSafeInteger(p.cost) &&
      Number.isSafeInteger(p.lots),
  )
  s.entries.push({ ...p, id, time, type, lots, cost, price, amount, realized, balance: u.balance })
  if (p.lots === 0) s.positions.splice(s.positions.indexOf(p), 1)
}
// Always run on a transaction-local copy. Never expose credentials in the market state.
export function apply(s: State, actor: Actor, cmd: Command, now: number) {
  const u = register(s, actor, now)
  ensure(cmd && typeof cmd.key === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(cmd.key) && cmd.action)
  const id = actor.id + ':' + cmd.key
  ensure(!s.requests.includes(id), 'duplicate')
  ensure(!u.blocked, 'blocked')
  const a = cmd.action
  if (['block', 'create', 'edit', 'pause', 'settle'].includes(a.type)) ensure(actor.admin, 'admin')
  if (a.type === 'seen') u.seen = now
  else if (a.type === 'block') {
    const target = s.users.find((v) => v.id === a.user)
    ensure(target && target.id !== actor.id && typeof a.blocked === 'boolean')
    target.blocked = a.blocked
  } else if (a.type === 'create') {
    const data = verify(a.data, now)
    ensure(!s.markets.some((x) => x.id === 'm-' + cmd.key), 'duplicate')
    s.markets.unshift({
      ...data,
      id: 'm-' + cmd.key,
      anchor: now,
      delta: 0,
      volume: 0,
      liquidity: 10000,
      created: now,
      heat: 0,
      custom: true,
    })
  } else {
    const m = s.markets.find((v) => v.id === a.market)
    ensure(m, 'missing')
    if (a.type === 'favorite') {
      if (u.favorites.includes(m.id)) u.favorites = u.favorites.filter((x) => x !== m.id)
      else u.favorites.push(m.id)
    } else if (a.type === 'comment') {
      ensure(typeof a.body === 'string' && a.body.trim().length > 0 && a.body.length <= 500)
      s.comments.unshift({ id, user: u.id, name: u.name, market: m.id, body: a.body.trim(), time: now })
    } else {
      ensure(m.result === undefined, 'settled')
      if (a.type === 'buy' || a.type === 'sell') {
        ensure(status(m, now) === 'open', 'closed')
        ensure(Number.isInteger(a.option) && m.outcomes[a.option] && ['YES', 'NO'].includes(a.side))
        ensure(
          Number.isSafeInteger(a.quantity) &&
            a.quantity > 0 &&
            a.quantity < Number.MAX_SAFE_INTEGER / (a.type === 'sell' ? 100 : 1),
        )
        const price = quote(m, a.option, now, a.side)
        ensure(price === a.price, 'moved')
        const p = s.positions.find((x) => same(x, u.id, m.id, a.option, a.side))
        const { lots, amount } = fill(a)
        ensure(lots > 0, 'small')
        if (a.type === 'buy') ensure(a.quantity <= u.balance, 'funds')
        else ensure(p && lots <= p.lots, 'holdings')
        const pos = p ?? { user: u.id, market: m.id, side: a.side, option: a.option, lots: 0, cost: 0 }
        if (!p) s.positions.push(pos)
        book(s, u, pos, id, now, a.type, price, lots)
        m.volume += amount / UNIT
        m.traded = true
      } else if (a.type === 'edit') {
        const d = verify(a.data, now, m)
        if (
          !m.traded &&
          JSON.stringify(m.outcomes.map((o) => o.price)) !==
            JSON.stringify(d.outcomes.map((o) => o.price))
        ) {
          m.anchor = now
          m.delta = 0
          if (m.pausedAt) m.pausedAt = now
        }
        Object.assign(m, d)
      } else if (a.type === 'pause') {
        ensure(typeof a.pause === 'boolean')
        if (a.pause) m.pausedAt ??= now
        else delete m.pausedAt
      } else if (a.type === 'settle') {
        ensure(
          Number.isInteger(a.result) &&
            (m.outcomes.length === 1 ? [0, 1].includes(a.result) : Boolean(m.outcomes[a.result])),
        )
        m.result = a.result
        m.resolvedAt = now
        const positions = s.positions.filter((p) => p.market === m.id)
        for (const [index, p] of positions.entries()) {
          const owner = s.users.find((v) => v.id === p.user)!
          book(s, owner, p, id + ':' + index, now, 'settle', quote(m, p.option, now, p.side), p.lots)
        }
      } else ensure(false)
    }
  }
  s.requests.push(id)
}
// Reconstruct a position and equity from fills, inclusive of cash payouts.
export function equity(entries: Entry[], markets: Market[], at: number) {
  let value = START
  const byId = new Map(markets.map((m) => [m.id, m]))
  for (const e of entries) {
    if (e.time > at) continue
    const mark = quote(byId.get(e.market)!, e.option, at, e.side) * e.lots
    value += (e.type === 'buy' ? 1 : -1) * (mark - e.amount)
  }
  return value
}
export function view(s: State, actor: Actor, now: number): View {
  const me = s.users.find((u) => u.id === actor.id)!
  const admin = actor.admin && !me.blocked
  const period = periodStarts(now)
  const mine = s.entries.filter((e) => e.user === me.id)
  const ranks = s.users
    .filter((u) => !u.blocked)
    .map((u) => {
      const entries = s.entries.filter((e) => e.user === u.id)
      const total = equity(entries, s.markets, now)
      const gains = period.map((d) => total - equity(entries, s.markets, d - 1))
      const volume = entries.reduce((sum, e) => sum + (e.type === 'settle' ? 0 : e.amount), 0)
      return { user: u.id, name: u.name, gains, volume }
    })
  return {
    me,
    admin,
    ranks,
    markets: s.markets,
    comments: s.comments,
    serverTime: now,
    users: admin ? s.users : [me],
    entries: admin ? s.entries : mine,
    positions: admin ? s.positions : s.positions.filter((p) => p.user === me.id),
    feed: s.entries
      .filter((e) => e.type !== 'settle')
      .slice(-300)
      .reverse()
      .map(({ id, market, side, option, price, lots, time, type }, index) => ({
        id: actor.id === id.split(':')[0] ? id : 'public-' + index,
        market,
        side,
        option,
        price,
        lots,
        time,
        type,
      })),
  }
}
export function totals(v: View, now: number) {
  const positions = v.positions.filter((p) => p.user === v.me.id)
  const entries = v.entries.filter((e) => e.user === v.me.id)
  const value = positions.reduce(
    (sum, p) =>
      sum +
      stockValue(
        p,
        v.markets.find((m) => m.id === p.market)!,
        now,
      ),
    0,
  )
  const wealth = value + v.me.balance
  return { positions, entries, value, wealth, profit: wealth - START }
}
