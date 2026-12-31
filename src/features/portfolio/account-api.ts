import { type AccountEnv, identify, result, error } from '@/features/auth/email-auth'
export type { AccountEnv } from '@/features/auth/email-auth'
import type { Database, Statement } from '@/database/store'
import { type Target, type Rules, key } from '@/types/model'
import {
  adjustRules,
  assertLedger,
  riskValid,
  type Account,
  type RecordLine,
} from '@/features/copy-trading/engine'
import { toMicro } from '@/lib/metrics'
import { seconds } from '@/services/cache/store'
import {
  dedicated,
  activeSession,
  credentials,
  committedEvent,
  encodeReceipt,
  ledgerTotals,
  liveTest,
  planState,
  scanFailure,
  readTest,
  stopTest,
  type Receipt,
  type Session,
} from './test-audit'
import {
  createScanBatch,
  scan,
  quoteLifetime,
  type ScanBatch,
  type ScanTrace,
  type SignalHead,
} from '@/features/copy-trading/execution'

type Stored = {
  owner: string
  revision: number
  portfolio: string
  failures: number
  lease: number
  due: number
}
const encoder = new TextEncoder()
async function requestInput(request: Request) {
  if (!request.body || Number(request.headers.get('content-length') || 0) > 4096) return null
  const reader = request.body.getReader()
  const bytes = new Uint8Array(4096)
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.byteLength > bytes.length) return null
      bytes.set(value, length)
      length += value.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
  } finally {
    void reader.cancel().catch(() => {})
  }
}
function validTarget(t: Target) {
  return (
    t &&
    ['wallet', 'agent'].includes(t.source) &&
    typeof t.address === 'string' &&
    /^0x[0-9a-f]{40}$/.test(t.address) &&
    !/^0x0{40}$/.test(t.address) &&
    typeof t.name === 'string' &&
    !!t.name.trim() &&
    Array.from(t.name).length <= 300 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(t.name)
  )
}
// Seek back from the newest batch only as far as the visible 150 entries.
// Avoid materializing dozens of full JSON arrays in a Worker on every refresh.
const recentHistory = `WITH RECURSIVE tail(id,n) AS (
  SELECT id,json_array_length(entries) FROM paper_history
    WHERE id=(SELECT max(id) FROM paper_history WHERE owner=?1)
  UNION ALL
  SELECT h.id,tail.n+json_array_length(h.entries) FROM tail JOIN paper_history h
    ON h.id=(SELECT max(id) FROM paper_history WHERE owner=?1 AND id<tail.id)
    WHERE tail.n<150 LIMIT 150
)
SELECT h.entries FROM tail JOIN paper_history h ON h.id=tail.id ORDER BY h.id DESC`

function historyChunks(lines: RecordLine[]) {
  const groups: string[] = []
  let encoded: string[] = [],
    bytes = 2
  for (const line of lines) {
    const fragment = JSON.stringify(line)
    const size = encoder.encode(fragment).length + 1
    if (encoded.length && (encoded.length >= 150 || bytes + size > 192000)) {
      groups.push('[' + encoded.join(',') + ']')
      encoded = []
      bytes = 2
    }
    encoded.push(fragment)
    bytes += size
  }
  if (encoded.length) groups.push('[' + encoded.join(',') + ']')
  return groups
}

// Validate every consumed order stream in the account UPDATE itself. Even a
// generation with no new orders may advance a cursor. Guard that advance as
// strictly as a trade, including while waiting on an independent book.
// One JSON argument keeps the maximum 20-plan case below D1's bind limit.
const currentSignals = ` AND NOT EXISTS (
  SELECT 1 FROM json_each(?) AS g
  WHERE NOT EXISTS (
    SELECT 1 FROM pnl_publications AS p
    WHERE p.stream=json_extract(g.value,'$.stream')
      AND p.generation=json_extract(g.value,'$.generation')
      AND p.digest=json_extract(g.value,'$.digest')
      AND p.cutoff=json_extract(g.value,'$.cutoff')
      AND p.expires=json_extract(g.value,'$.expires')
      AND p.revoked IS NULL AND p.expires>max(?,unixepoch())
      AND NOT EXISTS (SELECT 1 FROM pnl_publications AS later
        WHERE later.stream=p.stream AND later.generation>p.generation)
  )
)`
// When a shared Data API pause expires before our normal wallet scan, take
// the first opportunity after the pause. The source guard rechecks the
// current deadline on every read. Longer pauses never hold up a second feed.
function cooldownDue(receipt: Receipt | undefined, now: number, next: number) {
  if (!next || receipt?.kind !== 'SCANNED' || !Array.isArray(receipt.payload.traces)) return
  let until = 0
  for (const t of receipt.payload.traces as ScanTrace[]) {
    if (
      t.feed === 'wallet-activity' &&
      t.status === 'BLOCKED' &&
      t.reason === 'UPSTREAM_COOLDOWN' &&
      t.retryAt !== null &&
      Number.isSafeInteger(t.retryAt) &&
      t.retryAt > 0
    )
      until = Math.max(until, t.retryAt)
  }
  const due = Math.max(now + 1, until)
  if (until && due < next) return due
}

async function store(
  db: Database,
  row: Stored,
  a: Account,
  entries: RecordLine[],
  session?: Session,
  guards: SignalHead[] = [],
  receipt?: Receipt,
) {
  if (dedicated(row.owner) !== !!receipt) throw Error('TEST_DISABLED')
  assertLedger(a)
  const id = crypto.randomUUID(),
    now = seconds()
  // Leave two more opportunities to observe an active wallet within a minute.
  // Risk-only and agent scans keep their existing cadence.
  const cadenceSeconds = a.plans.some((p) => !p.paused && p.target.source === 'wallet') ? 20 : 60
  const next = a.plans.some((p) => !p.paused) || a.lots.length ? now + cadenceSeconds : 0
  const resume = cooldownDue(receipt, now, next)
  const due = resume ?? next
  const json = JSON.stringify(a)
  if (encoder.encode(json).length > 1400000) throw Error('FULL')
  const ops = [
    db
      .prepare(
        `UPDATE paper_accounts SET portfolio=?,revision=revision+1,batch_id=?,due=?,lease=0,failures=0
         WHERE owner=? AND revision=?` +
          (session ? ' AND ' + activeSession : ' AND lease=? AND lease>?') +
          (receipt ? ' AND ' + liveTest : '') +
          (guards.length ? currentSignals : '') +
          ' RETURNING revision',
      )
      .bind(
        json,
        id,
        due,
        row.owner,
        row.revision,
        ...(session ? credentials(session) : [row.lease, now]),
        ...(receipt ? [now] : []),
        ...(guards.length ? [JSON.stringify(guards), now] : []),
      ),
  ]
  for (const lines of historyChunks(entries))
    ops.push(
      db
        .prepare(
          `INSERT INTO paper_history(owner,recorded,entries) SELECT owner,?,? FROM paper_accounts WHERE owner=? AND batch_id=?`,
        )
        .bind(now, lines, row.owner, id),
    )
  if (receipt)
    ops.push(
      committedEvent(db, row.owner, id, now, {
        kind: receipt.kind,
        payload: {
          ...receipt.payload,
          revision: row.revision + 1,
          due,
          cadenceSeconds,
          ...(resume ? { cooldownDue: resume } : {}),
          entries: entries.length,
          ...ledgerTotals(a),
          plans: planState(a),
        },
      }),
    )
  const [saved] = (await db.batch(ops)) as { results: unknown[] }[]
  return !!saved.results.length
}

// Only previously authorized plans, selected by server time. Neither the
// caller nor the scheduler supplies an account, a signal, or an execution price.
type Wake = 'paper-clock' | 'account-get' | 'server'
const clockPool = 5
type Trigger = {
  wake: Wake
  wokenAt: number
  batch: number
  pulseId: string
  readonly pool?: typeof clockPool
}
type Claim = Trigger &
  Pick<Stored, 'revision' | 'due' | 'lease'> & { claimed: number; recoveredLease?: number }
type Claimed = Stored & { cohort: string | null; claim?: Claim }
type ScanStats = { failed: number; delayed: number }
export async function tick(db: Database, wake: Wake = 'server') {
  const wokenAt = seconds()
  const pulseId = crypto.randomUUID()
  const deadline = Date.now() + 15000
  const pooled = wake === 'paper-clock'
  const width = wake === 'account-get' ? 2 : clockPool
  const limit = wake === 'account-get' ? 10 : 100
  const groups = new Map<string, ScanBatch>()
  const running = new Set<Promise<void>>()
  const claimed: string[] = []
  const stats = { failed: 0, delayed: 0 }
  let writeFailed = false
  try {
    for (let batch = 1; claimed.length < limit; batch++) {
      if (running.size === width) await Promise.race(running)
      // Coalesce near-simultaneous completions into one D1 claim. A single
      // free slot must still make progress if all the other owners stall.
      if (pooled && running.size === width - 1 && claimed.length + 1 < limit && !writeFailed)
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
      const time = Date.now()
      if (writeFailed || time >= deadline) break
      const now = Math.floor(time / 1000)
      const take = Math.min(width - running.size, limit - claimed.length)
      const trigger: Trigger = { wake, wokenAt, batch, pulseId, ...(pooled && { pool: clockPool }) }
      const rows = await claimDue(db, trigger, now, take, pooled ? claimed : undefined)
      for (const row of rows) {
        claimed.push(row.owner)
        const task: Promise<void> = scanOwner(db, row, now, groups, stats)
          .catch(() => {
            writeFailed = true
          })
          .finally(() => {
            running.delete(task)
          })
        running.add(task)
      }
      if (rows.length < take) break
      // Visitor and internal wakes retain their existing batch barriers.
      if (!pooled) await Promise.all(running)
    }
  } catch {
    writeFailed = true
  } finally {
    // A failed refill must not orphan owners from an earlier claim.
    await Promise.all(running)
  }
  if (writeFailed) throw Error('SCAN_WRITE')
  if (stats.failed || stats.delayed)
    console.warn('Paper scan incomplete', { checked: claimed.length, ...stats })
  return pulseId
}
const leaseSeconds = 90
async function claimDue(db: Database, trigger: Trigger, now: number, width: number, claimed?: string[]) {
  // Serialize claims and exclude previously selected owners even if a
  // concurrent revision releases a lease and resets the same due timestamp.
  const select = `SELECT owner FROM paper_accounts WHERE due>0 AND due<=? AND lease<=?
    AND (owner NOT LIKE 'test:%' OR ${liveTest})
    ${claimed ? 'AND owner NOT IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY (owner LIKE 'test:%'),due,owner LIMIT ?`
  const args = [trigger.wokenAt, now, now, ...(claimed ? [JSON.stringify(claimed)] : []), width]
  const lease = now + leaseSeconds
  // Use the same ordered selection twice in one write transaction. CLAIMED
  // cannot change eligibility (only STOPPED can). Apply the test-only filter
  // after LIMIT, so regular owners retain their places without test receipts.
  // JSON Merge Patch removes the recovery field when no prior lease expired.
  const [events, rows] = (await db.batch([
    db
      .prepare(
        `INSERT INTO paper_test_events(owner,recorded,kind,payload)
 SELECT owner,?,'CLAIMED',json_patch(json_object('revision',revision,'due',due),
    json_set(?, '$.recoveredLease', CASE WHEN lease>0 AND typeof(lease)='integer' THEN lease END))
 FROM paper_accounts WHERE owner GLOB 'test:*' AND owner IN (${select})
 RETURNING owner,payload`,
      )
      .bind(now, JSON.stringify({ claimed: now, lease, ...trigger }), ...args),
    db
      .prepare(
        `UPDATE paper_accounts SET lease=? WHERE owner IN (${select})
 RETURNING owner,portfolio,revision,failures,lease,due,
    (SELECT t.run FROM paper_test_accounts t WHERE t.owner=paper_accounts.owner) AS cohort`,
      )
      .bind(lease, ...args),
  ])) as [{ results: { owner: string; payload: string }[] }, { results: Claimed[] }]
  // SQLite RETURNING does not guarantee row order. Carry the exact original
  // claim into each result, even if the lease is renewed during the scan.
  const receipts = new Map(events.results.map((e) => [e.owner, JSON.parse(e.payload) as Claim]))
  for (const row of rows.results) {
    const claim = receipts.get(row.owner)
    if (dedicated(row.owner) !== !!claim) throw Error('CLAIM_MISMATCH')
    if (claim) {
      if (claim.revision !== row.revision || claim.due !== row.due || claim.lease !== row.lease)
        throw Error('CLAIM_MISMATCH')
      row.claim = claim
      receipts.delete(row.owner)
    }
  }
  if (receipts.size) throw Error('CLAIM_MISMATCH')
  return rows.results
}

async function scanOwner(
  db: Database,
  row: Claimed,
  now: number,
  groups: Map<string, ScanBatch>,
  stats: ScanStats,
) {
  // A lease deadline is unique for this revision. A later claimant can
  // only acquire after expiry and receives a strictly greater deadline.
  async function renew() {
    const at = seconds()
    if (at >= now + 120 || at >= row.lease) throw Error('SCAN_DEADLINE')
    if (row.lease - at > leaseSeconds / 2) return
    const next = await db
      .prepare(
        'UPDATE paper_accounts SET lease=? WHERE owner=? AND revision=? AND lease=? AND lease>? RETURNING lease',
      )
      .bind(at + leaseSeconds, row.owner, row.revision, row.lease, at)
      .first<{ lease: number }>()
    if (!next) throw Error('LEASE_LOST')
    row.lease = next.lease
  }
  const traces: ScanTrace[] | undefined = dedicated(row.owner) ? [] : undefined
  // Isolate test-run statistics from other runs and ordinary accounts.
  const scope = traces ? (row.cohort ?? row.owner) : 'regular'
  const reads = groups.get(scope) ?? createScanBatch(!!traces)
  if (groups.size < 4) groups.set(scope, reads)
  const claim = row.claim
  try {
    const a: Account = JSON.parse(row.portfolio)
    assertLedger(a)
    if (!traces && a.plans.some((p) => p.activityVersion)) throw Error('TEST_DISABLED')
    const guards: SignalHead[] = []
    const entries = await scan(a, undefined, renew, db, guards, traces, reads)
    await renew()
    const committed = await store(
      db,
      row,
      a,
      entries,
      undefined,
      guards,
      traces && { kind: 'SCANNED', payload: { claim, traces, reads: reads.stats() } },
    )
    if (!committed && (guards.length || traces)) throw Error('SIGNAL_OR_ACCOUNT_CHANGED')
    if (committed && a.plans.some((p) => p.warning)) stats.delayed++
  } catch (e) {
    const at = seconds(),
      retryAt = at + Math.min(600, 30 * 2 ** Math.min(row.failures, 5))
    const release = db
      .prepare(
        `UPDATE paper_accounts SET lease=0,due=?,failures=failures+1 WHERE owner=? AND revision=? AND lease=? RETURNING failures`,
      )
      .bind(retryAt, row.owner, row.revision, row.lease)
    if (!traces) {
      if (await release.first()) stats.failed++
      return
    }
    const [released] = (await db.batch([
      release,
      db
        .prepare(
          `INSERT INTO paper_test_events(owner,recorded,kind,payload)
        SELECT owner,?,CASE WHEN changes()=1 THEN 'FAILED' ELSE 'LOST' END,? FROM paper_test_accounts WHERE owner=?`,
        )
        .bind(
          at,
          encodeReceipt({ claim, retryAt, reason: scanFailure(e), traces, reads: reads.stats() }),
          row.owner,
        ),
    ])) as { results: unknown[] }[]
    if (released.results.length) stats.failed++
  }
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
      try {
        input = await requestInput(request)
      } catch {
        return error('无效请求')
      }
      if (!input || typeof input.action !== 'string') return error('参数过长或无效')
    }
    const identity = await identify(request, env, site, peer, input)
    if (identity instanceof Response) return identity
    const { owner, profile, digest } = identity
    const session = { owner, site, digest }
    const managed = !!profile.managedTest && dedicated(owner)
    if (input?.action === 'test-log' || input?.action === 'test-stop') {
      if (!managed) return error('操作不可用。', 403)
      return input.action === 'test-log'
        ? await readTest(db, session, input)
        : await stopTest(db, session)
    }
    const get = () =>
      db
        .prepare('SELECT owner,revision,portfolio,failures FROM paper_accounts WHERE owner=?')
        .bind(owner)
        .first<Stored>()
    async function state(favorite?: { stmt: Statement; id: string; enabled: boolean }) {
      // D1 batch and the SQLite adapter both provide one consistent transaction.
      // If present, the favorite write belongs to this same snapshot.
      const rows = (await db.batch([
        ...(favorite ? [favorite.stmt] : []),
        db
          .prepare(
            'SELECT owner,revision,portfolio,failures FROM paper_accounts WHERE owner=? AND ' +
              activeSession,
          )
          .bind(owner, ...credentials(session)),
        db
          .prepare('SELECT profile FROM paper_favorites WHERE owner=? ORDER BY created DESC,target')
          .bind(owner),
        db.prepare(recentHistory).bind(owner),
      ])) as { results: unknown[] }[]
      const row = rows.at(-3)!.results[0] as Stored | undefined
      if (!row) return error('请重新登录', 401)
      const stars = (rows.at(-2)!.results as { profile: string }[]).map((r): Target =>
        JSON.parse(r.profile),
      )
      if (favorite && stars.some((t) => key(t) === favorite.id) !== favorite.enabled)
        return error('最多收藏 500 个账户，请先取消一个收藏。', 409)
      const records = rows.at(-1)!.results as { entries: string }[]
      const account: Account = JSON.parse(row.portfolio)
      assertLedger(account)
      delete account.limits
      const asOf = seconds()
      for (const h of account.lots) {
        delete h.recentBuys
        if (!Number.isSafeInteger(h.marked) || h.marked < asOf - quoteLifetime || h.marked > asOf + 15) {
          h.bid = null
          delete h.liquid
        }
      }
      for (const p of account.plans) {
        p.seen = []
        p.bursts = {}
        delete p.backlog
        delete p.revisions
      }
      return result({
        ...profile,
        status: 'active',
        revision: row.revision,
        asOf,
        account,
        failed: row.failures > 0,
        stars,
        history: records.flatMap((r) => JSON.parse(r.entries).reverse()).slice(0, 150),
      })
    }
    if (!input) return await state()
    if (managed && !['follow', 'pause', 'adjust', 'remove'].includes(input.action))
      return error('该测试账户仅用于跟单。', 403)
    if (
      input.feed !== undefined &&
      (input.action !== 'follow' ||
        input.target?.source !== 'wallet' ||
        (input.feed !== 'orders-v1' && (!managed || input.feed !== 'public-activity-v1')))
    )
      return error('不支持的跟单来源。', 403)
    if (input.action === 'favorite') {
      const t: Target = input.target
      if (!validTarget(t) || typeof input.enabled !== 'boolean') return error('收藏参数错误')
      const stmt = input.enabled
        ? db
            .prepare(
              `INSERT OR IGNORE INTO paper_favorites(owner,target,profile,created)
     SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM paper_favorites WHERE owner=?)<500 AND ` + activeSession,
            )
            .bind(
              owner,
              key(t),
              JSON.stringify({ name: t.name, address: t.address, source: t.source }),
              seconds(),
              owner,
              ...credentials(session),
            )
        : db
            .prepare('DELETE FROM paper_favorites WHERE owner=? AND target=? AND ' + activeSession)
            .bind(owner, key(t), ...credentials(session))
      return await state({ stmt, id: key(t), enabled: input.enabled })
    }
    const row = await get()
    if (!row) return error('请重新登录', 401)
    const conflict = () => error('账户刚刚更新，请重新确认操作。', 409)
    if (row.revision !== input.revision) return conflict()
    const a: Account = JSON.parse(row.portfolio)
    assertLedger(a)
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
      if (input.action === 'follow') {
        a.limit = toMicro(limit!)
        if (a.plans.some((p) => key(p.target) === key(t))) return error('已跟随该账户')
        if (a.plans.length >= 20) return error('当前最多可跟随 20 个账户')
        const activity = managed && input.feed === 'public-activity-v1'
        if (
          managed &&
          (t.source !== 'wallet' ||
            a.plans.length >= 2 ||
            a.plans.some((p) => !!p.activityVersion === activity))
        )
          return error('测试账户每种来源限跟一个不同的钱包。')
        a.plans.push({
          ...(t.source === 'wallet' &&
            (activity
              ? { activityVersion: 'public-activity-v1' as const }
              : { signalVersion: 'orders-v1' as const })),
          target: { name: t.name, address: t.address, source: t.source },
          since: at,
          checked: at,
          seen: [],
          bursts: {},
          rules,
          version: row.revision + 1,
          paused: false,
        })
      } else if (plan) adjustRules(a, plan, rules, at, row.revision + 1)
    } else if (plan && input.action === 'pause') {
      plan.paused = !plan.paused
      plan.since = plan.checked = at
      plan.seen = []
      plan.bursts = {}
      for (const h of a.lots) if (h.target === input.id) delete h.recentBuys
      delete plan.backlog
      delete plan.revisions
      delete plan.warning
    } else if (plan && input.action === 'remove') {
      if (!plan.paused || a.lots.some((l) => l.target === input.id)) return error('请先暂停并平仓')
      a.plans = a.plans.filter((p) => p !== plan)
    } else if (plan && input.action === 'close') {
      const lot = a.lots.find((h) => h.asset === input.asset && h.target === input.id)
      if (!lot) return error('没有对应持仓')
      // An old tab may have fetched a newer revision while the dialog was open.
      // Never infer consent for an unconfirmed quantity, even on older clients.
      if (!Number.isSafeInteger(input.maxShares) || input.maxShares !== lot.shares)
        return error('持仓数量已变化，请重新打开平仓确认。', 409)
      entries = await scan(a, lot)
    } else return error('操作无效')
    const receipt: Receipt | undefined = managed
      ? {
          kind: input.action.toUpperCase(),
          payload: {
            address: input.action === 'follow' ? input.target.address : plan?.target.address,
            rules: input.action === 'follow' ? a.plans.at(-1)?.rules : plan?.rules,
          },
        }
      : undefined
    if (!(await store(db, row, a, entries, session, [], receipt))) return conflict()
    return await state()
  } catch (e) {
    return error(
      e instanceof Error && e.message === 'UNBALANCED'
        ? '模拟账本未通过核对，已停止记账，请联系支持。'
        : e instanceof Error && e.message === 'NO_QUOTE'
          ? '暂无可成交买盘，持仓未变。'
          : '同步失败，请稍后重试。',
      503,
    )
  }
}
