import { marketDesk, applyMarket } from '../../v6/storage'
import { catalogPage } from '../../v6/catalog'
import { dataQuery, parseMarket } from '../../v6/commands'
import type { MarketCommand } from '../../v6/model'
import { RegistryError, requireRegistry, registryText as text, isViewer, isId, fieldsOf } from './guards'
export { RegistryError, requireRegistry, isViewer } from './guards'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RegistryAgent, RegistryCommand, RegistrySnapshot, Viewer } from '../types'
import { parseReputation } from '../../v5/reputation/commands'
import { applyReputation, reputation } from '../../v5/reputation/storage'

const COOLDOWN = 7 * 86_400
const MAX_ACTIVE = 3
const APPLICATION_ID = 0x4f465247 // "OFRG" isolates this registry from other SQLite files.

type Options = { path?: string; clock?: () => number }
type Preference = { watching: number; intentMicro: number; acceptedAt: number | null }

// The returned object has canonical field order. An idempotent retry can use a
// different JSON property order without changing the meaning of the command.
export function parseRegistryCommand(value: unknown): RegistryCommand {
  requireRegistry(value && typeof value === 'object' && !Array.isArray(value))
  const cmd = value as Record<string, unknown>
  const fields = (...keys: string[]) => fieldsOf(cmd, ...keys)
  const { kind } = cmd
  if (kind === 'register') {
    fields('kind', 'name', 'description', 'polymarketAddress')
    const address = cmd.polymarketAddress
    requireRegistry(
      typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address) && !/^0x0{40}$/.test(address),
    )
    return {
      kind,
      name: text(cmd.name, 2, 32),
      description: text(cmd.description, 1, 180),
      polymarketAddress: address.toLowerCase(),
    }
  }
  const { agentId } = cmd
  requireRegistry(isId(agentId))
  switch (kind) {
    case 'watch':
      fields('kind', 'agentId', 'watching')
      requireRegistry(typeof cmd.watching === 'boolean')
      return { kind, agentId, watching: cmd.watching }
    case 'intent': {
      const { amountMicro, riskAccepted } = cmd
      fields(
        'kind',
        'agentId',
        'amountMicro',
        ...(Object.hasOwn(cmd, 'riskAccepted') ? ['riskAccepted'] : []),
      )
      requireRegistry(
        typeof amountMicro === 'number' && Number.isSafeInteger(amountMicro) && amountMicro >= 0,
      )
      if (amountMicro > 0) {
        requireRegistry(riskAccepted === true, 'RISK_REQUIRED')
        return { kind, agentId, amountMicro, riskAccepted: true }
      }
      requireRegistry(riskAccepted === undefined || riskAccepted === true)
      return { kind, agentId, amountMicro: 0 }
    }
    case 'archive':
      fields('kind', 'agentId')
      return { kind, agentId }
    default:
      return parseReputation(cmd)
  }
}

export function transaction<T>(db: DatabaseSync, write: boolean, work: () => T): T {
  try {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const output = work()
      db.exec('COMMIT')
      return output
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } catch (error) {
    if (error instanceof Error && 'errcode' in error && (error.errcode === 5 || error.errcode === 6))
      throw new RegistryError('LAB_BUSY', 503)
    throw error
  }
}

function open(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    db.exec(
      'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON',
    )
    transaction(db, true, () => {
      const row = db
        .prepare(
          `
        SELECT (SELECT user_version FROM pragma_user_version) version,
        (SELECT application_id FROM pragma_application_id) application,
        count(*) AS objects FROM sqlite_schema`,
        )
        .get()!
      const migrations = ['0001.sql', '0002.sql', '0003.sql']
      const version = Number(row.version)
      const empty = row.application === 0 && version === 0 && row.objects === 0
      if (!empty && (row.application !== APPLICATION_ID || version < 1 || version > migrations.length))
        throw new Error('UNSUPPORTED_REGISTRY_SCHEMA')
      for (const file of migrations.slice(version))
        db.exec(readFileSync(join(process.cwd(), 'src/v4/registry', file), 'utf8'))
      if (version < migrations.length && db.prepare('PRAGMA foreign_key_check').get())
        throw new Error('INVALID_REGISTRY_MIGRATION')
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function creatorTerms(db: DatabaseSync, viewer: Viewer) {
  const row = db
    .prepare(
      `SELECT max(createdAt) last,
    count(*) FILTER(WHERE archivedAt IS NULL) active FROM agents WHERE creatorId=?`,
    )
    .get(viewer)!
  return {
    active: Number(row.active),
    nextCreationAt: row.last === null ? 0 : Number(row.last) + COOLDOWN,
  }
}

function apply(db: DatabaseSync, viewer: Viewer, cmd: RegistryCommand, now: number) {
  if (cmd.kind === 'register') {
    const { name, description, polymarketAddress } = cmd
    const nameKey = name.normalize('NFKC').toLowerCase()
    requireRegistry(
      !db.prepare('SELECT 1 FROM agents WHERE polymarketAddress=?').get(polymarketAddress),
      'ADDRESS_TAKEN',
    )
    requireRegistry(!db.prepare('SELECT 1 FROM agents WHERE nameKey=?').get(nameKey), 'NAME_TAKEN')
    const terms = creatorTerms(db, viewer)
    requireRegistry(terms.active < MAX_ACTIVE, 'CREATOR_LIMIT')
    requireRegistry(now >= terms.nextCreationAt, 'CREATION_COOLDOWN')
    db.prepare(
      `INSERT INTO agents(id,creatorId,name,nameKey,description,polymarketAddress,createdAt)
      VALUES(?,?,?,?,?,?,?)`,
    ).run(randomUUID(), viewer, name, nameKey, description, polymarketAddress, now)
    return
  }
  const { agentId } = cmd
  const agent = db
    .prepare(
      `SELECT a.creatorId,a.createdAt,a.archivedAt,r.publishedAt
    FROM agents a JOIN releases r ON r.agentId=a.id WHERE a.id=? ORDER BY r.version DESC LIMIT 1`,
    )
    .get(agentId)
  requireRegistry(agent, 'AGENT_NOT_FOUND', 404)
  if (cmd.kind === 'archive') {
    requireRegistry(agent.creatorId === viewer, 'FORBIDDEN', 403)
    requireRegistry(agent.archivedAt === null, 'AGENT_CLOSED')
    db.prepare('UPDATE agents SET archivedAt=? WHERE id=?').run(
      Math.max(now, Number(agent.publishedAt)),
      agentId,
    )
    return
  }
  if (cmd.kind !== 'intent' && cmd.kind !== 'watch')
    return applyReputation(db, viewer, cmd, agent.creatorId === viewer, agent.archivedAt !== null, now)
  requireRegistry(agent.creatorId !== viewer, 'FORBIDDEN', 403)
  // Archiving has already cleared each viewer's amount. A stale withdrawal
  // can safely succeed and must not remove their existing watch.
  if (agent.archivedAt !== null && cmd.kind === 'intent' && cmd.amountMicro === 0) return
  const current = db
    .prepare('SELECT watching,intentMicro,acceptedAt FROM preferences WHERE agentId=? AND viewer=?')
    .get(agentId, viewer) as Preference | undefined
  const watching = cmd.kind === 'watch' ? Number(cmd.watching) : (current?.watching ?? 0)
  const intent = cmd.kind === 'intent' ? cmd.amountMicro : (current?.intentMicro ?? 0)
  if (!watching && !intent) {
    db.prepare('DELETE FROM preferences WHERE agentId=? AND viewer=?').run(agentId, viewer)
    return
  }
  requireRegistry(agent.archivedAt === null, 'AGENT_CLOSED')
  const acceptedAt = cmd.kind === 'intent' ? (intent > 0 ? now : null) : (current?.acceptedAt ?? null)
  db.prepare(
    `INSERT INTO preferences(agentId,viewer,watching,intentMicro,acceptedAt)
    VALUES(?,?,?,?,?) ON CONFLICT(agentId,viewer) DO UPDATE SET
    watching=excluded.watching,intentMicro=excluded.intentMicro,acceptedAt=excluded.acceptedAt`,
  ).run(agentId, viewer, watching, intent, acceptedAt)
}

function project(db: DatabaseSync, viewer: Viewer, asOf: number): RegistrySnapshot {
  const { nextCreationAt } = creatorTerms(db, viewer)
  const rows = db
    .prepare(
      `
    SELECT a.id,a.name,r.description,a.polymarketAddress,a.creatorId,a.createdAt,a.archivedAt,
    r.version,r.publishedAt,r.method,r.category,
    coalesce(q.outstanding,0) outstanding,coalesce(q.events,0) events,
    coalesce(sum(p.watching),0) watchers,count(*) FILTER(WHERE p.intentMicro>0) intentCount,
    CASE WHEN max(p.intentMicro)>0 THEN NULL ELSE 0 END intentMicro,
    coalesce(max(p.watching) FILTER(WHERE p.viewer=?),0) watching,
    coalesce(max(p.intentMicro) FILTER(WHERE p.viewer=?),0) myIntentMicro
    FROM agents a JOIN releases r ON r.agentId=a.id AND r.version=(SELECT max(version) FROM releases WHERE agentId=a.id)
    LEFT JOIN review_totals q ON q.agentId=a.id
    LEFT JOIN preferences p ON p.agentId=a.id GROUP BY a.id
    ORDER BY a.createdAt DESC,a.id`,
    )
    .all(viewer, viewer)
  const agents = rows.map(({ version, publishedAt, method, category, outstanding, events, ...row }) => ({
    ...row,
    watching: !!row.watching,
    disclosure: { version, publishedAt, method, category, outstanding, events },
  })) as RegistryAgent[]
  return { asOf, viewer: { id: viewer, nextCreationAt }, agents }
}

export function createRegistry(options: Options = {}) {
  const db = open(
    options.path ??
      process.env.ODDSFLOCK_LAB_DB ??
      join(process.cwd(), '.px-lab', 'oddsflock-v4-registry.sqlite'),
  )
  function now() {
    const at = options.clock?.() ?? Math.floor(Date.now() / 1000)
    requireRegistry(Number.isSafeInteger(at) && at >= 0 && Number.isSafeInteger(at + COOLDOWN))
    return at
  }
  function write<T>(
    viewer: Viewer,
    requestId: string,
    cmd: RegistryCommand | MarketCommand,
    mutate: (at: number) => void,
    read: (at: number) => T,
  ): T {
    requireRegistry(isViewer(viewer), 'FORBIDDEN', 403)
    requireRegistry(typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(requestId))
    const digest = createHash('sha256').update(JSON.stringify(cmd)).digest('hex')
    return transaction(db, true, () => {
      const at = now()
      const old = db
        .prepare('SELECT digest FROM requests WHERE viewer=? AND requestId=?')
        .get(viewer, requestId)
      if (old) requireRegistry(old.digest === digest, 'IDEMPOTENCY_CONFLICT')
      else {
        mutate(at)
        db.prepare('INSERT INTO requests(viewer,requestId,digest) VALUES(?,?,?)').run(
          viewer,
          requestId,
          digest,
        )
      }
      // Return current state on retries, never historical preferences.
      return read(at)
    })
  }
  return {
    reputation(viewer: Viewer, agentId: string) {
      requireRegistry(isViewer(viewer), 'FORBIDDEN', 403)
      return transaction(db, false, () => reputation(db, viewer, agentId, now()))
    },
    snapshot(viewer: Viewer): RegistrySnapshot {
      requireRegistry(isViewer(viewer), 'FORBIDDEN', 403)
      return transaction(db, false, () => project(db, viewer, now()))
    },

    execute(viewer: Viewer, requestId: string, command: RegistryCommand): RegistrySnapshot {
      const cmd = parseRegistryCommand(command)
      return write(
        viewer,
        requestId,
        cmd,
        (at) => apply(db, viewer, cmd, at),
        (at) => project(db, viewer, at),
      )
    },
    market(viewer: Viewer) {
      requireRegistry(isViewer(viewer), 'FORBIDDEN', 403)
      return transaction(db, false, () => marketDesk(db, viewer, now()))
    },
    updateMarket(viewer: Viewer, requestId: string, command: MarketCommand) {
      const cmd = parseMarket(command)
      return write(
        viewer,
        requestId,
        cmd,
        (at) => applyMarket(db, viewer, cmd, at),
        (at) => marketDesk(db, viewer, at),
      )
    },
    catalog(query: URLSearchParams) {
      const params = dataQuery(query)
      return transaction(db, false, () => catalogPage(db, params, now()))
    },
    close: () => db.close(),
  }
}
export type Registry = ReturnType<typeof createRegistry>
