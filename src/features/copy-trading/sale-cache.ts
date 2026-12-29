// Private namespace in the existing server-side cache. Discovery endpoints
// construct board/detail/route keys themselves and never accept a cache key.
// Never store a plan, user, RPC response, address, token or transaction hash.
import type { Database } from '@/database/store'
import { canonical } from '@/features/reconciliation/amount'
import { seconds } from '@/services/cache/store'
import { check, type InventoryProof, type Sale } from './sale-evidence'

type Verified = Extract<InventoryProof, { kind: 'POLYGON' }>
const prefix = 'sale-proof:v1:'
export const saleLifetime = 1800
const ref = (v: unknown) => typeof v === 'string' && /^sha256:[A-Za-z0-9+/]{43}=$/.test(v)
const natural = (v: number) => Number.isSafeInteger(v) && v >= 0
export async function fingerprint(value: unknown) {
  const bytes = new TextEncoder().encode(canonical(value))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return 'sha256:' + btoa(String.fromCharCode(...new Uint8Array(digest)))
}
export async function saleKey(version: unknown, wallet: string, sale: Sale) {
  return prefix + (await fingerprint([version, wallet, sale]))
}
export type SavedSale = { proof: Verified; anchor: string }
type Row = { cache_key: string; expires: number; touched: number; payload: string }

// Only the full two-provider verification path creates a checkpoint. A
// recheck never extends its lifetime. Cap both cardinality and payload size.
export async function saveSale(db: Database, key: string, saved: SavedSale) {
  check(key.startsWith(prefix) && ref(key.slice(prefix.length)))
  const now = saved.proof.observedAt,
    expiry = now + saleLifetime
  const payload = canonical({ ...saved, checksum: await fingerprint([key, expiry, saved]) })
  check(payload.length <= 1024)
  await db.batch([
    db
      .prepare(
        `INSERT INTO discovery_cache(cache_key,payload,touched,expires) VALUES(?,?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload,touched=excluded.touched,
      expires=excluded.expires WHERE touched<=excluded.touched`,
      )
      .bind(key, payload, now, expiry),
    db.prepare(`DELETE FROM discovery_cache WHERE cache_key IN
      (SELECT cache_key FROM discovery_cache WHERE cache_key GLOB 'sale-proof:*'
        ORDER BY touched DESC,cache_key LIMIT -1 OFFSET 128)`),
  ])
}

// The checksum detects damaged or misplaced rows in the trusted application
// database. It cannot replace live independent confirmation of the block.
export async function loadSales(db: Database, keys: Map<string, Sale>) {
  check(keys.size > 0 && keys.size <= 4)
  const now = seconds()
  const { results } = await db
    .prepare(
      `SELECT cache_key,payload,touched,expires FROM discovery_cache
    WHERE expires>? AND length(CAST(payload AS BLOB))<=1024 AND cache_key IN (${[...keys].map(() => '?').join(',')})`,
    )
    .bind(now, ...keys.keys())
    .all<Row>()
  const output = new Map<string, SavedSale>()
  for (const { cache_key: key, payload, touched, expires } of results) {
    const sale = keys.get(key)
    if (!sale || !key.startsWith(prefix) || touched > now || expires !== touched + saleLifetime) continue
    try {
      const { proof: p, anchor, checksum } = JSON.parse(payload) as SavedSale & { checksum: string }
      const saved = { proof: p, anchor }
      if (
        canonical({ ...saved, checksum }) !== payload ||
        !ref(anchor) ||
        !ref(p.digest) ||
        Object.keys(p).sort().join(' ') !==
          'block blockAfter blockAt digest finalized issuer kind observedAt orderIndex sourceBefore sourceShares txIndex witnesses' ||
        p.kind !== 'POLYGON' ||
        p.witnesses !== 2 ||
        !['ctf', 'manager'].includes(p.issuer) ||
        !natural(p.block) ||
        p.block < 2 ||
        !natural(p.finalized) ||
        p.finalized <= p.block ||
        !natural(p.txIndex) ||
        !natural(p.orderIndex) ||
        !natural(p.blockAfter) ||
        !natural(p.sourceBefore) ||
        p.sourceBefore < sale.size ||
        p.sourceShares !== sale.size ||
        p.blockAt !== sale.at ||
        !natural(touched) ||
        p.observedAt !== touched ||
        touched < p.blockAt ||
        checksum !== (await fingerprint([key, expires, saved]))
      )
        continue
      output.set(key, saved)
    } catch {
      // A cache miss may only be replaced by full verification.
    }
  }
  return output
}
