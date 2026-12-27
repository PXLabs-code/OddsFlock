import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Viewer } from '../../v4/types'
import { isId, requireRegistry as accept } from '../../v4/registry/guards'
import {
  reviewState,
  type ReputationCommand,
  type Release,
  type Reputation,
  type Review,
  type ReviewEvent,
} from './model'

function readReviews(db: DatabaseSync, viewer: Viewer, agentId: string, caseId?: string) {
  const rows = db
    .prepare(
      `SELECT q.id,q.version,q.topic,q.reporter=? AS mine,e.at,e.actor,e.action,e.reason
    FROM reviews q JOIN review_events e ON e.caseId=q.id
    WHERE q.agentId=?` +
        (caseId ? ' AND q.id=?' : '') +
        ' ORDER BY q.id,e.seq',
    )
    .all(viewer, agentId, ...(caseId ? [caseId] : []))
  const cases = new Map<string, Review>()
  for (const row of rows) {
    const { id, version, topic, mine, ...event } = row
    const key = String(id)
    const item: Review = cases.get(key) ?? {
      id: key,
      version: Number(version),
      topic: topic as Review['topic'],
      mine: !!mine,
      events: [],
    }
    item.events.push(event as unknown as ReviewEvent)
    cases.set(key, item)
  }
  return [...cases.values()].sort((a, b) => b.events[0].at - a.events[0].at)
}

export function reputation(db: DatabaseSync, viewer: Viewer, agentId: string, asOf: number): Reputation {
  accept(isId(agentId))
  const agent = db.prepare('SELECT archivedAt FROM agents WHERE id=?').get(agentId)
  accept(agent, 'AGENT_NOT_FOUND', 404)
  const releases = db
    .prepare(
      `SELECT version,publishedAt,category,method,description,changes FROM releases
  WHERE agentId=? ORDER BY version DESC`,
    )
    .all(agentId)
    .map((row) => ({ ...row })) as Release[]
  accept(releases.length, 'READ_FAILED', 503)
  return {
    schema: 'oddsflock.reputation.v1',
    agentId,
    asOf,
    archivedAt: agent.archivedAt as number | null,
    releases,
    reviews: readReviews(db, viewer, agentId),
  }
}

export function applyReputation(
  db: DatabaseSync,
  viewer: Viewer,
  cmd: ReputationCommand,
  owner: boolean,
  archived: boolean,
  now: number,
) {
  const { agentId, kind } = cmd
  if (kind === 'publish') {
    accept(owner, 'FORBIDDEN', 403)
    accept(!archived, 'AGENT_CLOSED')
    const last = db
      .prepare(
        'SELECT version,publishedAt,category,method,description,changes FROM releases WHERE agentId=? ORDER BY version DESC LIMIT 1',
      )
      .get(agentId)!
    accept(cmd.expected === last.version, 'RELEASE_CHANGED')
    accept(now >= Number(last.publishedAt), 'CLOCK_CHANGED')
    const { category, method, description, changes } = cmd
    accept(
      last.description !== description ||
        last.method !== method ||
        last.category !== category ||
        last.changes !== changes,
      'NO_CHANGES',
    )
    db.prepare(
      'INSERT INTO releases(agentId,version,publishedAt,category,method,description,changes) VALUES (?,?,?,?,?,?,?)',
    ).run(agentId, cmd.expected + 1, now, category, method, description, changes)
    return
  }
  if (kind === 'question') {
    accept(!owner, 'FORBIDDEN', 403)
    const r = db
      .prepare('SELECT publishedAt FROM releases WHERE agentId=? AND version=?')
      .get(agentId, cmd.version)
    accept(r, 'RELEASE_NOT_FOUND', 404)
    accept(now >= Number(r.publishedAt), 'CLOCK_CHANGED')
    accept(
      !db
        .prepare('SELECT 1 FROM reviews WHERE agentId=? AND version=? AND topic=? AND reporter=?')
        .get(agentId, cmd.version, cmd.topic, viewer),
      'QUESTION_EXISTS',
    )
    const id = randomUUID()
    db.prepare('INSERT INTO reviews(id,agentId,version,topic,reporter) VALUES(?,?,?,?,?)').run(
      id,
      agentId,
      cmd.version,
      cmd.topic,
      viewer,
    )
    db.prepare(
      "INSERT INTO review_events(caseId,seq,at,actor,action,reason) VALUES(?,1,?,'reporter','open',?)",
    ).run(id, now, cmd.reason)
    return
  }
  const item = readReviews(db, viewer, agentId, cmd.caseId)[0]
  accept(item, 'QUESTION_NOT_FOUND', 404)
  accept(
    kind === 'answer' ? owner : kind === 'withdraw' ? item.mine : owner || item.mine,
    'FORBIDDEN',
    403,
  )
  const { events } = item
  const state = reviewState(events)
  accept(events.length === cmd.expected, 'QUESTION_CHANGED')
  accept(
    !state.withdrawn && !(kind === 'answer' && state.answered) && !(kind === 'refer' && state.referred),
    'QUESTION_CLOSED',
  )
  accept(now >= events.at(-1)!.at, 'CLOCK_CHANGED')
  db.prepare('INSERT INTO review_events(caseId,seq,at,actor,action,reason) VALUES(?,?,?,?,?,?)').run(
    cmd.caseId,
    events.length + 1,
    now,
    owner ? 'publisher' : 'reporter',
    kind,
    kind === 'answer' ? cmd.reason : null,
  )
}
