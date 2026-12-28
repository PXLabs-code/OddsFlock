import { type AccountEnv, identify, result, error } from '@/features/auth/email-auth'
export type { AccountEnv } from '@/features/auth/email-auth'
import type { Database } from '@/database/store'
import { type Target, type Rules, key } from '@/types/model'
import { riskValid, type Account, type RecordLine } from '@/features/copy-trading/engine'
import { toMicro } from '@/lib/metrics'
import { seconds } from '@/services/cache/store'
import { scan } from '@/features/copy-trading/execution'

type Stored = { owner: string; revision: number; portfolio: string; failures: number }
const encoder = new TextEncoder()
function validTarget(t: Target) {
  return (
    t &&
    ['wallet', 'agent'].includes(t.source) &&
    /^0x[0-9a-f]{40}$/.test(t.address) &&
    typeof t.name === 'string' &&
    t.name.length <= 180
  )
}
async function store(db: Database, row: Stored, a: Account, entries: RecordLine[]) {
  const id = crypto.randomUUID(),
    now = seconds()
  const due = a.plans.some((p) => !p.paused) || a.lots.length ? now + 60 : 0
  const json = JSON.stringify(a)
  if (encoder.encode(json).length > 1400000) throw Error('FULL')
  const ops = [
    db
      .prepare(
        `UPDATE paper_accounts SET portfolio=?,revision=revision+1,batch_id=?,due=?,lease=0,failures=0 WHERE owner=? AND revision=? RETURNING revision`,
      )
      .bind(json, id, due, row.owner, row.revision),
  ]
  if (entries.length)
    ops.push(
      db
        .prepare(
          `INSERT INTO paper_history(owner,recorded,entries) SELECT owner,?,? FROM paper_accounts WHERE owner=? AND batch_id=?`,
        )
        .bind(now, JSON.stringify(entries), row.owner, id),
    )
  const [saved] = (await db.batch(ops)) as { results: unknown[] }[]
  return !!saved.results.length
}

// Only previously authorized plans, selected by server time. Neither the
// caller nor the scheduler supplies an account, a signal, or an execution price.
export async function tick(db: Database) {
  const deadline = Date.now() + 15000
  for (let batch = 0; batch < 5 && Date.now() < deadline; batch++) {
    if ((await scanDue(db)) < 2) break
  }
}
async function scanDue(db: Database) {
  const now = seconds()
  const rows = await db
    .prepare(
      `UPDATE paper_accounts SET lease=? WHERE owner IN
 (SELECT owner FROM paper_accounts WHERE due>0 AND due<=? AND lease<=? ORDER BY due LIMIT 2)
 RETURNING owner,portfolio,revision,failures`,
    )
    .bind(now + 90, now, now)
    .all<Stored>()
  await Promise.all(
    rows.results.map(async (row) => {
      try {
        const a: Account = JSON.parse(row.portfolio)
        const entries = await scan(a)
        await store(db, row, a, entries)
      } catch {
        await db
          .prepare(
            `UPDATE paper_accounts SET lease=0,due=?,failures=failures+1 WHERE owner=? AND revision=?`,
          )
          .bind(seconds() + Math.min(600, 30 * 2 ** Math.min(row.failures, 5)), row.owner, row.revision)
          .all()
      }
    }),
  )
  return rows.results.length
}

export async function accountApi(request: Request, env: AccountEnv, site: string, peer = 'shared') {
  const url = new URL(request.url)
  if (
    url.origin !== site ||
    url.search ||
    !['GET', 'POST'].includes(request.method) ||
    request.headers.get('x-oddsflock') !== 'account' ||
    ![null, 'same-origin'].includes(request.headers.get('sec-fetch-site')) ||
    (request.method === 'POST' &&
      (request.headers.get('origin') !== site ||
        request.headers.get('content-type') !== 'application/json'))
  )
    return error('来源不匹配', 403)
  const db = env.DB
  try {
    let input
    if (request.method === 'POST') {
      if (Number(request.headers.get('content-length') || 0) > 4096) return error('参数过长')
      const text = await request.text()
      if (text.length > 4096) return error('参数过长')
      try {
        input = JSON.parse(text)
      } catch {
        return error('无效请求')
      }
      if (!input || typeof input.action !== 'string') return error('无效请求')
    }
    const identity = await identify(request, env, site, peer, input)
    if (identity instanceof Response) return identity
    const { owner, profile } = identity
    const get = () =>
      db
        .prepare('SELECT owner,revision,portfolio,failures FROM paper_accounts WHERE owner=?')
        .bind(owner)
        .first<Stored>()
    async function state() {
      const row = await get()
      if (!row) return error('请重新登录', 401)
      const stars = await db
        .prepare('SELECT profile FROM paper_favorites WHERE owner=? ORDER BY created DESC')
        .bind(owner)
        .all<{ profile: string }>()
      const records = await db
        .prepare('SELECT entries FROM paper_history WHERE owner=? ORDER BY id DESC LIMIT 50')
        .bind(owner)
        .all<{ entries: string }>()
      const account: Account = JSON.parse(row.portfolio)
      for (const p of account.plans) {
        p.seen = []
        p.bursts = {}
      }
      return result({
        ...profile,
        status: 'active',
        revision: row.revision,
        account,
        failed: row.failures > 0,
        stars: stars.results.map((r) => JSON.parse(r.profile)),
        history: records.results.flatMap((r) => JSON.parse(r.entries).reverse()).slice(0, 150),
      })
    }
    if (!input) return await state()
    const row = await get()
    if (!row) return error('请重新登录', 401)
    if (input.action === 'favorite') {
      const t: Target = input.target
      if (!validTarget(t) || typeof input.enabled !== 'boolean') return error('收藏参数错误')
      const stmt = input.enabled
        ? db
            .prepare(
              `INSERT OR IGNORE INTO paper_favorites(owner,target,profile,created)
     SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM paper_favorites WHERE owner=?)<500`,
            )
            .bind(
              owner,
              key(t),
              JSON.stringify({ name: t.name, address: t.address, source: t.source }),
              seconds(),
              owner,
            )
        : db.prepare('DELETE FROM paper_favorites WHERE owner=? AND target=?').bind(owner, key(t))
      await stmt.all()
      return await state()
    }
    const conflict = () => error('账户刚刚更新，请重新确认操作。', 409)
    if (row.revision !== input.revision) return conflict()
    const a: Account = JSON.parse(row.portfolio)
    const plan = a.plans.find((p) => key(p.target) === input.id)
    let entries: RecordLine[] = []
    const at = seconds()
    if (input.action === 'follow' || input.action === 'adjust') {
      const t: Target = input.action === 'follow' ? input.target : plan?.target
      if (!validTarget(t) || !riskValid(input.rules)) return error('请检查跟单参数')
      const { capital, mode, value, cap, sync, limit, stop, take } = input.rules as Rules
      const rules = { capital, mode, value, cap, sync, limit, stop, take }
      if (a.capital && input.action === 'follow' && a.limit !== toMicro(limit!)) return conflict()
      if (a.capital === 0) a.cash = a.capital = toMicro(capital)
      if (a.capital !== toMicro(capital)) return error('每个账户共用一份模拟本金')
      a.limit = toMicro(limit!)
      if (input.action === 'follow') {
        if (a.plans.some((p) => key(p.target) === key(t))) return error('已跟随该账户')
        if (a.plans.length >= 20) return error('当前最多可跟随 20 个账户')
        a.plans.push({
          target: { name: t.name, address: t.address, source: t.source },
          since: at,
          checked: at,
          seen: [],
          bursts: {},
          rules,
          paused: false,
        })
      } else if (plan) plan.rules = rules
    } else if (plan && input.action === 'pause') {
      plan.paused = !plan.paused
      plan.since = plan.checked = at
      plan.seen = []
      plan.bursts = {}
    } else if (plan && input.action === 'remove') {
      if (!plan.paused || a.lots.some((l) => l.target === input.id)) return error('请先暂停并平仓')
      a.plans = a.plans.filter((p) => p !== plan)
    } else if (plan && input.action === 'close') {
      const lot = a.lots.find((h) => h.asset === input.asset && h.target === input.id)
      if (!lot) return error('没有对应持仓')
      entries = await scan(a, lot)
    } else return error('操作无效')
    if (!(await store(db, row, a, entries))) return conflict()
    return await state()
  } catch (e) {
    return error(
      e instanceof Error && e.message === 'NO_QUOTE'
        ? '暂无可成交买盘，持仓未变。'
        : '同步失败，请稍后重试。',
      503,
    )
  }
}
