import type { WalletDatabase } from '../web3/auth/store'

export type Runtime = {
  db?: WalletDatabase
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

// The local Node preview has no D1 binding. Hosted workers coordinate through D1,
// including when two different isolates try to refresh the same key.
export class SnapshotStore {
  constructor(private db?: WalletDatabase) {}
  async get(key: string): Promise<Entry> {
    if (!this.db) return local.get(key) ?? empty
    return (
      (await this.db
        .prepare('SELECT * FROM discovery_cache WHERE cache_key=?')
        .bind(key)
        .first<Entry>()) ?? empty
    )
  }
  async claim(key: string, now: number, owner: string, revision: number) {
    if (!this.db) {
      const old = local.get(key) ?? empty
      if (old.lease > now || old.retry_at > now || old.revision !== revision) return false
      if (local.size >= 256 && !local.has(key)) {
        for (const [id, row] of local)
          if (row.lease <= now) {
            local.delete(id)
            break
          }
      }
      local.set(key, { ...old, lease: now + 45, owner })
      return true
    }
    // Check the cooldown and grant a single lease in one statement. A high
    // number of distinct deep links must not crowd out scheduled board reads.
    const row = await this.db
      .prepare(
        `INSERT INTO discovery_cache(cache_key,lease,owner,touched)
      SELECT ?,?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM discovery_cache WHERE cache_key='cooldown' AND retry_at>?
      ) AND (?=1 OR (SELECT count(*) FROM discovery_cache WHERE touched>? AND cache_key LIKE 'detail:%')<16)
      ON CONFLICT(cache_key) DO UPDATE SET lease=excluded.lease,owner=excluded.owner,touched=excluded.touched
      WHERE lease<=? AND retry_at<=? AND revision=? RETURNING owner`,
      )
      .bind(
        key,
        now + 45,
        owner,
        now,
        now,
        Number(key.startsWith('board:')),
        now - 10,
        now,
        now,
        revision,
      )
      .first()
    return !!row
  }
  async finish(key: string, owner: string, next: Entry, cooldown = 0) {
    if (!this.db) {
      if (local.get(key)?.owner === owner) local.set(key, next)
      return
    }
    const db = this.db
    const now = seconds()
    const ops = [
      db
        .prepare(
          `UPDATE discovery_cache SET payload=?, work=?, retry_at=?, expires=?,
      lease=0, owner='', failures=?, touched=?, revision=revision+1 WHERE cache_key=? AND owner=?`,
        )
        .bind(next.payload, next.work, next.retry_at, next.expires, next.failures, now, key, owner),
    ]
    if (cooldown)
      ops.push(
        db
          .prepare(
            `INSERT INTO discovery_cache(cache_key,retry_at,touched)
      VALUES ('cooldown',?,?) ON CONFLICT(cache_key) DO UPDATE SET retry_at=max(retry_at,excluded.retry_at), touched=excluded.touched`,
          )
          .bind(now + cooldown, now),
      )
    if (key.startsWith('board:') || Math.random() < 0.05)
      ops.push(
        db
          .prepare(
            `DELETE FROM discovery_cache WHERE cache_key IN
        (SELECT cache_key FROM discovery_cache WHERE touched<? AND retry_at<=? LIMIT 128)`,
          )
          .bind(now - 86400, now),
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
    await db.batch(ops)
  }
}

type Result<T> = { data?: T; work?: string; retry?: boolean }
type Refresh<T> = (work: string, failures: number) => Promise<Result<T>>
export type Snapshot<T> = { value?: T; stale?: boolean; updating?: boolean; retry?: number }

export async function cached<T>(
  runtime: Runtime,
  key: string,
  ttl: number,
  maxAge: number,
  refresh: Refresh<T>,
  cooldown: () => number,
): Promise<Snapshot<T>> {
  const store = new SnapshotStore(runtime.db)
  const now = seconds()
  const old = await store.get(key)
  const value: T | undefined = old.payload && old.expires > now ? JSON.parse(old.payload) : undefined
  if (old.retry_at > now)
    return { value, stale: old.failures > 0, retry: old.failures ? old.retry_at - now : undefined }
  if (old.lease > now) return { value, stale: true, updating: true }
  const owner = crypto.randomUUID()
  if (!(await store.claim(key, now, owner, old.revision))) {
    const wait = (await store.get('cooldown')).retry_at - now
    return { value, stale: true, updating: wait <= 0, retry: Math.max(1, wait) }
  }
  async function update(): Promise<Snapshot<T>> {
    const result: Result<T> = await refresh(old.work, old.failures).catch(() => ({ retry: true }))
    const end = seconds()
    const failed = !!result.retry
    const failures = failed ? old.failures + 1 : 0
    const wait = failed ? Math.max(cooldown(), [3, 12, 60, 180][Math.min(failures - 1, 3)]) : 0
    const publish = result.data !== undefined && (!failed || value === undefined)
    const next: Entry = {
      ...empty,
      revision: old.revision + 1,
      failures,
      work: result.work ?? (failed ? old.work : ''),
      payload: publish ? JSON.stringify(result.data) : old.payload,
      expires: publish ? end + maxAge : old.expires,
      retry_at: failed ? end + wait : result.work ? 0 : end + ttl,
    }
    await store.finish(key, owner, next, cooldown())
    return {
      value: publish ? result.data : value,
      stale: failed,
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
