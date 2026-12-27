import { fieldsOf, isId, registryText, requireRegistry as accept, revision } from '../v4/registry/guards'
import type { DataQuery, MarketCommand } from './model'

export function parseMarket(value: unknown): MarketCommand {
  accept(value && typeof value === 'object' && !Array.isArray(value))
  const cmd = value as Record<string, unknown>
  const { kind, agentId, subscriptionId } = cmd
  if (kind === 'market.profile') {
    fieldsOf(cmd, 'kind', 'expected', 'alias', 'bio')
    const alias = registryText(cmd.alias, 2, 36)
    const key = alias.normalize('NFKC').toLowerCase()
    accept(!/^(?:maker[- _]?0?\d+|demo[- _]?[ab]|oddsflock|admin|official|官方|管理员)$/.test(key))
    return { kind, expected: revision(cmd.expected, 0), alias, bio: registryText(cmd.bio, 1, 200) }
  }
  if (kind === 'market.clear') {
    fieldsOf(cmd, 'kind', 'expected')
    return { kind, expected: revision(cmd.expected) }
  }
  accept(isId(agentId))
  if (kind === 'market.subscribe') {
    fieldsOf(cmd, 'kind', 'agentId', 'version')
    return { kind, agentId, version: revision(cmd.version) }
  }
  accept(isId(subscriptionId))
  if (kind === 'market.read') {
    fieldsOf(cmd, 'kind', 'agentId', 'subscriptionId', 'through')
    return { kind, agentId, subscriptionId, through: revision(cmd.through) }
  }
  accept(kind === 'market.unsubscribe')
  fieldsOf(cmd, 'kind', 'agentId', 'subscriptionId')
  return { kind, agentId, subscriptionId }
}

// This read-only local data interface has no concept of viewer identity.
// A follow-up page must name the exact public revision of the first page.
export function dataQuery(q: URLSearchParams): DataQuery {
  const dataset = q.get('data')
  accept(dataset === 'catalog' || dataset === 'developers' || dataset === 'releases')
  const agentId = q.get('agent') ?? undefined
  accept(dataset === 'releases' ? isId(agentId) : agentId === undefined)
  const limit = q.get('limit') ?? '25'
  accept(/^[1-9][0-9]?$/.test(limit) && Number(limit) <= 50)
  const after = q.get('after') ?? undefined
  const revision = q.get('revision') ?? undefined
  if (after !== undefined) {
    accept(isId(after) && typeof revision === 'string' && /^[0-9a-f]{64}$/.test(revision))
    if (dataset === 'releases') accept(/^[1-9][0-9]{0,14}$/.test(after))
  } else accept(revision === undefined)
  accept(q.size === 1 + Number(q.has('limit')) + Number(!!agentId) + (after ? 2 : 0))
  return { dataset, agentId, limit: Number(limit), after, revision }
}
