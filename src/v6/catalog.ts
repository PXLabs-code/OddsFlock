// Explicit public projections. No reads from preferences, subscriptions,
// paper books, or the request ledger, even for revision computation.
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Viewer } from '../v4/types'
import type { Release } from '../v5/reputation/model'
import { requireRegistry as accept } from '../v4/registry/guards'
import { handleOf, type Developer, type Listing, type CatalogPage, type DataQuery } from './model'

export function developers(db: DatabaseSync): Developer[] {
  const rows = db
    .prepare(
      `SELECT a.creatorId,p.alias,p.bio,
      CASE WHEN p.alias IS NULL THEN NULL ELSE p.updatedAt END updatedAt,
      count(*) FILTER (WHERE a.archivedAt IS NULL) live,
      count(*) FILTER (WHERE a.archivedAt IS NOT NULL) archived
    FROM agents a LEFT JOIN publishers p ON a.creatorId=p.viewer
    GROUP BY a.creatorId ORDER BY a.creatorId`,
    )
    .all()
  return rows.map((row) => ({
    handle: handleOf(row.creatorId as Viewer),
    alias: row.alias as string | null,
    bio: row.bio as string | null,
    updatedAt: row.updatedAt as number | null,
    live: Number(row.live),
    archived: Number(row.archived),
  }))
}

const releaseFields = 'r.version,r.publishedAt,r.category,r.method,r.description,r.changes'
export function listings(db: DatabaseSync): Listing[] {
  const rows = db
    .prepare(
      `SELECT a.id,a.name,a.creatorId,a.polymarketAddress,a.createdAt,a.archivedAt,
      coalesce(q.outstanding,0) pendingQuestions,${releaseFields}
    FROM agents a JOIN releases r ON a.id=r.agentId
      AND r.version=(SELECT max(version) FROM releases WHERE agentId=a.id)
    LEFT JOIN review_totals q ON q.agentId=a.id
    ORDER BY r.publishedAt DESC,a.id`,
    )
    .all()
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    developer: handleOf(row.creatorId as Viewer),
    address: String(row.polymarketAddress),
    createdAt: Number(row.createdAt),
    archivedAt: row.archivedAt as number | null,
    verified: false,
    pendingQuestions: Number(row.pendingQuestions),
    release: {
      version: Number(row.version),
      publishedAt: Number(row.publishedAt),
      category: row.category as Release['category'],
      method: row.method as Release['method'],
      description: String(row.description),
      changes: String(row.changes),
    },
  }))
}

function digest(rows: unknown) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

export function catalogPage(db: DatabaseSync, q: DataQuery, asOf: number): CatalogPage {
  const { dataset, after, limit } = q
  const header = { schema: 'oddsflock.catalog.v1', dataset, local: true, asOf } as const
  if (dataset === 'releases') {
    const agentId = q.agentId!
    const latest = db
      .prepare('SELECT max(version) AS latest FROM releases WHERE agentId=?')
      .get(agentId)?.latest
    accept(typeof latest === 'number', 'AGENT_NOT_FOUND', 404)
    // All earlier versions are immutable, so the latest sequence fixes
    // every preceding page. Never read the entire history to paginate it.
    const revision = digest([dataset, agentId, latest])
    accept(!after || q.revision === revision, 'CATALOG_CHANGED')
    const upper = after ? Number(after) : latest + 1
    accept(!after || upper <= latest)
    const rows = db
      .prepare(
        `SELECT r.agentId,${releaseFields} FROM releases r
      WHERE r.agentId=? AND r.version<? ORDER BY r.version DESC LIMIT ?`,
      )
      .all(agentId, upper, limit)
      .map((row) => ({ ...row })) as (Release & { agentId: string })[]
    const last = rows.at(-1)?.version
    return { ...header, revision, rows, next: last !== undefined && last > 1 ? String(last) : null }
  }
  // The lab is limited to two demo creators. A release or bio change
  // between pages must force a restart instead of moving rows silently.
  const all = dataset === 'developers' ? developers(db) : listings(db)
  const id = (row: Listing | Developer) => ('handle' in row ? row.handle : row.id)
  const revision = digest([dataset, all])
  accept(!after || q.revision === revision, 'CATALOG_CHANGED')
  const start = after ? all.findIndex((row) => id(row) === after) + 1 : 0
  accept(!after || start !== 0)
  const rows = all.slice(start, start + limit)
  const next = start + limit < all.length ? id(rows.at(-1)!) : null
  return { ...header, revision, rows, next }
}
