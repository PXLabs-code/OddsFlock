import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Viewer } from '../v4/types'
import { requireRegistry as accept } from '../v4/registry/guards'
import { developers, listings } from './catalog'
import { handleOf, type MarketDesk, type MarketCommand, type Subscription } from './model'

function publisher(db: DatabaseSync, viewer: Viewer) {
  return db.prepare('SELECT alias,bio,revision,updatedAt FROM publishers WHERE viewer=?').get(viewer)
}

export function marketDesk(db: DatabaseSync, viewer: Viewer, at: number): MarketDesk {
  const subscriptions = db
    .prepare(
      `SELECT id,agentId,subscribedAt,sinceVersion,readThrough
    FROM subscriptions WHERE viewer=? ORDER BY subscribedAt DESC,agentId`,
    )
    .all(viewer)
    .map((r) => ({ ...r })) as Subscription[]
  return {
    at,
    viewer,
    handle: handleOf(viewer),
    profileRevision: Number(publisher(db, viewer)?.revision ?? 0),
    developers: developers(db),
    listings: listings(db),
    subscriptions,
  }
}

export function applyMarket(db: DatabaseSync, viewer: Viewer, cmd: MarketCommand, at: number) {
  if (cmd.kind === 'market.profile' || cmd.kind === 'market.clear') {
    const current = publisher(db, viewer)
    accept(db.prepare('SELECT 1 FROM agents WHERE creatorId=? LIMIT 1').get(viewer), 'NO_LISTINGS')
    accept((current?.revision ?? 0) === cmd.expected, 'PROFILE_CHANGED')
    const clear = cmd.kind === 'market.clear'
    const alias = clear ? null : cmd.alias
    const aliasKey = alias?.normalize('NFKC').toLowerCase() ?? null
    const bio = clear ? null : cmd.bio
    accept(!current || current.alias !== alias || current.bio !== bio, 'NO_CHANGES')
    accept(
      !db.prepare('SELECT 1 FROM publishers WHERE aliasKey=? AND viewer<>?').get(aliasKey, viewer),
      'ALIAS_TAKEN',
    )
    // Removal remains available if the local clock rolled back. Never
    // move the update counter or timestamp back when clearing a profile.
    const last = Number(current?.updatedAt ?? 0)
    accept(clear || at >= last, 'CLOCK_CHANGED')
    db.prepare(
      `INSERT INTO publishers(viewer,revision,updatedAt,alias,aliasKey,bio)
      VALUES (?,?,?,?,?,?) ON CONFLICT(viewer) DO UPDATE SET revision=excluded.revision,
      updatedAt=excluded.updatedAt,alias=excluded.alias,aliasKey=excluded.aliasKey,bio=excluded.bio`,
    ).run(viewer, cmd.expected + 1, Math.max(at, last), alias, aliasKey, bio)
    return
  }
  const { agentId } = cmd
  const current = db
    .prepare('SELECT id,readThrough FROM subscriptions WHERE viewer=? AND agentId=?')
    .get(viewer, agentId)
  if (cmd.kind === 'market.unsubscribe') {
    accept(current?.id === cmd.subscriptionId, 'SUBSCRIPTION_CHANGED')
    db.prepare('DELETE FROM subscriptions WHERE viewer=? AND id=? AND agentId=?').run(
      viewer,
      cmd.subscriptionId,
      agentId,
    )
    return
  }
  const agent = db
    .prepare(
      `SELECT creatorId,archivedAt,version,publishedAt FROM agents
    JOIN releases ON agentId=id WHERE id=? ORDER BY version DESC LIMIT 1`,
    )
    .get(agentId)
  accept(agent, 'AGENT_NOT_FOUND', 404)
  if (cmd.kind === 'market.subscribe') {
    accept(agent.creatorId !== viewer, 'FORBIDDEN', 403)
    accept(agent.archivedAt === null, 'AGENT_CLOSED')
    accept(!current, 'SUBSCRIPTION_CHANGED')
    accept(agent.version === cmd.version, 'RELEASE_CHANGED')
    accept(Number(agent.publishedAt) <= at, 'CLOCK_CHANGED')
    db.prepare(
      `INSERT INTO subscriptions(id,viewer,agentId,subscribedAt,sinceVersion,readThrough)
      VALUES(?,?,?,?,?,?)`,
    ).run(randomUUID(), viewer, agentId, at, cmd.version, cmd.version)
    return
  }
  accept(current?.id === cmd.subscriptionId, 'SUBSCRIPTION_CHANGED')
  // Acknowledge only the release the viewer actually selected. A newer
  // release arriving between display and click must remain unread.
  accept(
    cmd.through >= Number(current.readThrough) && cmd.through <= Number(agent.version),
    'RELEASE_CHANGED',
  )
  db.prepare('UPDATE subscriptions SET readThrough=? WHERE viewer=? AND agentId=? AND id=?').run(
    cmd.through,
    viewer,
    agentId,
    cmd.subscriptionId,
  )
}
