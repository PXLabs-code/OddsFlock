import { ServiceError, version, invalid } from '../agents/protocol'
import { executeV3 } from '../v3/execute'
import { type V3Network } from '../v3/config'
import type { V3ServerOptions } from '../v3/evidence'
import type { V3Book, V3Key } from '../v3/types'
import { keeperSnapshot } from './keeper/status'
import { nextTerms, seriesDirectory, seriesBySlug } from './series/registry'
import { validateHub, splitSeries } from './protocol'
import { replayAgents, replaySummary, replayMarkets } from './replay/board'
import { getReplayAgent } from './replay/details'
import { activity } from './directory/activity'
import { publicScores } from './directory/scores'

export async function routedV3(key: V3Key, value: unknown, net?: V3Network, options?: V3ServerOptions) {
  const { args, series } = splitSeries(value)
  // Never allow a URL, loopback fixture or MCP call to jump deployments.
  if (series && net) invalid('series')
  return executeV3(key, args, series?.net ?? net, options)
}
export async function hub(key: string, value: unknown, options?: V3ServerOptions, network?: V3Network) {
  const input = validateHub(key, value)
  if (key === 'activity') return activity(options?.db)
  if (key === 'series') {
    const series = seriesDirectory()
    return {
      version,
      testnet: true,
      series,
      marketCount: series.reduce((n, s) => n + s.count, 0),
      ...(input.asset
        ? { next: nextTerms(input.asset, input.after ?? Math.floor(Date.now() / 1000) + 180) }
        : {}),
    }
  }
  if (key === 'status') {
    const series = seriesBySlug(input.series ?? 'v3')
    if (!series || (network && input.series)) invalid('series')
    const book = (await executeV3('markets', {}, network ?? series.net, options)) as V3Book
    return { series: series.slug, ...keeperSnapshot(book) }
  }
  if (input.scope === 'internal') {
    if (key === 'agents') return { scope: 'internal', summary: replaySummary, agents: replayAgents }
    const agent = getReplayAgent(input.id!)
    if (!agent) throw new ServiceError('AGENT_NOT_FOUND', 'No matching internal strategy.', 404)
    return { scope: 'internal', agent, markets: replayMarkets }
  }
  return publicScores(options?.db, input.id)
}
