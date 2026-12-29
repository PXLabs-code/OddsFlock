import type { Database } from '@/database/store'

export type Runtime = {
  db?: Database
  background?: (task: Promise<void>) => void
}
type Entry = {
  payload: string
  work: string
  retry_at: number
  expires: number
  lease: number
  failures: number
  owner: string
  revision: number
}
const empty: Entry = {
  payload: '',
  work: '',
  retry_at: 0,
  expires: 0,
  lease: 0,
  failures: 0,
  owner: '',
  revision: 0,
}
const local = new Map<string, Entry>()
export const seconds = () => Math.floor(Date.now() / 1000)
function quotaKey(key: string) {
  if (key.startsWith('board:agent:')) return 'cooldown:olas'
  if (key.startsWith('detail:agent:')) return 'cooldown:bets'
  if (key.startsWith('board:wallet:') || key.startsWith('detail:')) return 'cooldown:polymarket'
  return 'cooldown:' + key
}
function extendQuota(db: Database, key: string, until: number, now: number) {
  return db
    .prepare(
      `INSERT INTO discovery_cache(cache_key,retry_at,touched)
       VALUES (?,?,?) ON CONFLICT(cache_key) DO UPDATE
       SET retry_at=excluded.retry_at, touched=excluded.touched WHERE retry_at<excluded.retry_at`,
    )
    .bind(quotaKey(key), until, now)
}
const archiveLife = 7 * 86400
export const archiveKey = (key: string, snapshot: string) => 'archive:' + key + ':' + snapshot

function remember(key: string, entry: Entry) {
  if (!local.has(key) && local.size >= 256) {
    const now = seconds()
    for (const [id, row] of local) {
      if (row.lease > now || (id.startsWith('cooldown:') && row.retry_at > now)) continue
      if (id.startsWith('board:') && row.expires > now) continue
      local.delete(id)
      break
    }
    if (local.size >= 256) return false
  }
  local.set(key, entry)
  return true
}

// The local Node preview has no D1 binding. Hosted workers coordinate through D1,
// including when two different isolates try to refresh the same key.
export class SnapshotStore {
  private readonly db?: Database
  constructor(db?: Database) {
    this.db = db
  }
  async get(key: string): Promise<Entry> {
    if (!this.db) return local.get(key) ?? empty
    return (
      (await this.db
        .prepare('SELECT * FROM discovery_cache WHERE cache_key=?')
        .bind(key)
        .first<Entry>()) ?? empty
    )
  }
  async pausedUntil(key: string) {
    const id = quotaKey(key)
    if (!this.db) return local.get(id)?.retry_at ?? 0
    const row = await this.db
      .prepare('SELECT retry_at FROM discovery_cache WHERE cache_key=?')
      .bind(id)
      .first<{ retry_at: number }>()
    return row?.retry_at ?? 0
  }
  async pauseSource(key: string, until: number) {
    const now = seconds()
    if (until <= now) return
    if (this.db) {
      await extendQuota(this.db, key, until, now).all()
      return
    }
    const quota = quotaKey(key)
    if ((local.get(quota)?.retry_at ?? 0) < until) remember(quota, { ...empty, retry_at: until })
  }
  async claim(key: string, now: number, owner: string, revision: number, obsolete = false) {
    if (!this.db) {
      const old = local.get(key) ?? empty
      if ((local.get(quotaKey(key))?.retry_at ?? 0) > now) return false
      if (old.lease > now || (!obsolete && old.retry_at > now) || old.revision !== revision) return false
      return remember(key, { ...old, lease: now + 45, owner })
    }
    // Check the cooldown and grant a single lease in one statement. A high
    // number of distinct deep links must not crowd out scheduled board reads.
    const row = await this.db
      .prepare(
        `INSERT INTO discovery_cache(cache_key,lease,owner,touched)
      SELECT ?,?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM discovery_cache WHERE cache_key=? AND retry_at>?
      ) AND (?=1 OR (SELECT count(*) FROM discovery_cache WHERE touched>? AND cache_key LIKE 'detail:%')<16)
      ON CONFLICT(cache_key) DO UPDATE SET lease=excluded.lease,owner=excluded.owner,touched=excluded.touched
      WHERE lease<=? AND (retry_at<=? OR ?=1) AND revision=? RETURNING owner`,
      )
      .bind(
        key,
        now + 45,
        owner,
        now,
        quotaKey(key),
        now,
        Number(key.startsWith('board:')),
        now - 10,
        now,
        now,
        Number(obsolete),
        revision,
      )
      .first()
    return !!row
  }
  async finish(key: string, owner: string, next: Entry, cooldown = 0, snapshot?: string) {
    if (!this.db) {
      if (local.get(key)?.owner !== owner) return false
      local.set(key, next)
      if (snapshot)
        remember(archiveKey(key, snapshot), { ...next, work: '', expires: seconds() + archiveLife })
      if (cooldown) await this.pauseSource(key, seconds() + cooldown)
      return true
    }
    const db = this.db
    const now = seconds()
    const ops = [
      db
        .prepare(
          `UPDATE discovery_cache SET payload=?, work=?, retry_at=?, expires=?,
      lease=0, owner='', failures=?, touched=?, revision=revision+1 WHERE cache_key=? AND owner=? RETURNING revision`,
        )
        .bind(next.payload, next.work, next.retry_at, next.expires, next.failures, now, key, owner),
    ]
    if (snapshot)
      ops.unshift(
        db
          .prepare(
            `INSERT OR IGNORE INTO discovery_cache(cache_key,payload,expires,touched)
          SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM discovery_cache WHERE cache_key=? AND owner=?)`,
          )
          .bind(archiveKey(key, snapshot), next.payload, now + archiveLife, now, key, owner),
      )
    if (cooldown) ops.push(extendQuota(db, key, now + cooldown, now))
    if (key.startsWith('board:') || Math.random() < 0.05)
      ops.push(
        db
          .prepare(
            `DELETE FROM discovery_cache WHERE cache_key IN
        (SELECT cache_key FROM discovery_cache WHERE touched<? AND retry_at<=? AND (cache_key NOT LIKE 'archive:%' OR expires<=?) LIMIT 128)`,
          )
          .bind(now - 86400, now, now),
      )
    if (ops.length > 1)
      ops.push(
        db
          .prepare(
            `DELETE FROM discovery_cache WHERE cache_key IN
      (SELECT cache_key FROM discovery_cache WHERE cache_key LIKE 'detail:%' AND lease<=?
        ORDER BY touched DESC LIMIT 128 OFFSET 1200)`,
          )
          .bind(now),
      )
    const written = (await db.batch(ops)) as { results: unknown[] }[]
    return written[snapshot ? 1 : 0].results.length > 0
  }
}

type Result<T> = {
  data?: T
  work?: string
  retry?: boolean
  // A rate-limited batch saved its progress. Keep the payload stale, but
  // use the quota window instead of escalating the ordinary error delay.
  deferFor?: number
  snapshot?: string
  nextAt?: number
  expiresAt?: number
}
type Refresh<T> = (
  work: string,
  failures: number,
  previous: T | undefined,
  shareCooldown: () => Promise<void>,
) => Promise<Result<T>>
export type Snapshot<T> = { value?: T; stale?: boolean; updating?: boolean; retry?: number }

export async function cached<T>(
  runtime: Runtime,
  key: string,
  ttl: number,
  maxAge: number,
  refresh: Refresh<T>,
  cooldown: () => number,
  usable?: (data: T, now: number) => boolean | Promise<boolean>,
): Promise<Snapshot<T>> {
  const store = new SnapshotStore(runtime.db)
  const now = seconds()
  const old = await store.get(key)
  let value: T | undefined
  let obsolete = false
  if (old.payload && old.expires > now) {
    try {
      const parsed: T = JSON.parse(old.payload)
      if (parsed != null && (!usable || (await usable(parsed, now)))) value = parsed
      else obsolete = true
    } catch {
      // Treat a broken payload as a miss, without bypassing an upstream
      // cooldown or serving the previous calculation method as a fallback.
      obsolete = true
    }
  }
  if (old.retry_at > now && (!obsolete || old.failures > 0)) {
    if (!old.failures && !old.work) return { value, stale: old.lease > now }
    const shared = await store.get(quotaKey(key))
    return { value, stale: true, retry: Math.max(old.retry_at, shared.retry_at) - now }
  }
  if (old.lease > now) return { value, stale: true, updating: true }
  const owner = crypto.randomUUID()
  if (!(await store.claim(key, now, owner, old.revision, obsolete))) {
    const wait = (await store.get(quotaKey(key))).retry_at - now
    return { value, stale: true, updating: wait <= 0, retry: Math.max(1, wait) }
  }
  async function update(): Promise<Snapshot<T>> {
    const work = obsolete ? '' : old.work
    let notified = 0
    async function shareCooldown() {
      const now = seconds()
      const until = now + cooldown()
      if (until <= now || until <= notified) return
      notified = until
      // Do not wait for the other members of a batch to finish. A later
      // deadline can extend the pause. finish() also writes it atomically.
      await store.pauseSource(key, until).catch(() => console.warn('Discovery cooldown write failed'))
    }
    const result: Result<T> = await refresh(work, old.failures, value, shareCooldown).catch(() => ({
      retry: true,
    }))
    const end = seconds()
    const failed = !!result.retry || !!result.deferFor
    const failures = result.retry ? old.failures + 1 : 0
    const backoff = result.retry ? [3, 12, 60, 180][Math.min(failures - 1, 3)] : 0
    const wait = failed ? Math.max(cooldown(), result.deferFor ?? 0, backoff) : 0
    const publish = result.data !== undefined && (!failed || value === undefined)
    const next: Entry = {
      ...empty,
      revision: old.revision + 1,
      failures,
      // Keep a deferred first read visibly stale even before there is a draft.
      work: result.work ?? (result.deferFor ? work || '{}' : failed ? work : ''),
      payload: publish ? JSON.stringify(result.data) : obsolete ? '' : old.payload,
      expires: publish
        ? Math.min(end + maxAge, result.expiresAt ?? Infinity)
        : obsolete
          ? 0
          : old.expires,
      retry_at: failed ? end + wait : result.work ? 0 : (result.nextAt ?? end + ttl),
    }
    if (!(await store.finish(key, owner, next, cooldown(), publish ? result.snapshot : undefined)))
      return { stale: true, updating: true }
    return {
      value: next.expires > end ? (publish ? result.data : value) : undefined,
      stale: failed || !!result.work || (publish && next.retry_at <= end),
      updating: !!result.work && !failed,
      retry: wait,
    }
  }
  if (runtime.background) {
    runtime.background(
      update()
        .then(() => {})
        .catch(() => console.warn('Discovery cache update failed')),
    )
    return { value, stale: true, updating: true }
  }
  return update()
}
