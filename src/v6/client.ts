import { catalogPageMatches } from './schema.mjs'
import { LabClientError, localJson } from '../v4/client'
import type { Viewer } from '../v4/types'
import type { MarketDesk, MarketCommand, CatalogPage, Dataset } from './model'

async function desk(
  viewer: Viewer,
  signal?: AbortSignal,
  action?: { command: MarketCommand; requestId: string },
): Promise<MarketDesk> {
  const reply = await localJson(
    new URLSearchParams({ viewer, market: 'desk' }),
    action && { viewer, ...action },
    signal,
  )
  const market = reply?.market
  if (
    market?.viewer !== viewer ||
    !Array.isArray(market.listings) ||
    !Array.isArray(market.developers) ||
    !Array.isArray(market.subscriptions) ||
    !Number.isSafeInteger(market.at)
  )
    throw new LabClientError(action ? 'RESULT_UNKNOWN' : 'READ_FAILED')
  return market
}
export function readMarket(viewer: Viewer, signal: AbortSignal) {
  return desk(viewer, signal)
}
export function changeMarket(viewer: Viewer, command: MarketCommand, requestId: string) {
  return desk(viewer, undefined, { command, requestId })
}

export async function pageOf<T extends Dataset>(
  dataset: T,
  signal: AbortSignal,
  agentId?: string,
  previous?: Pick<CatalogPage, 'revision' | 'next'>,
): Promise<CatalogPage<T>> {
  const params = new URLSearchParams({ data: dataset, limit: dataset === 'releases' ? '12' : '50' })
  if (agentId) params.set('agent', agentId)
  if (previous?.next) {
    params.set('after', previous.next)
    params.set('revision', previous.revision)
  }
  const response = await localJson(params, undefined, signal)
  const page: CatalogPage<T> = response?.page
  if (
    !catalogPageMatches(page, dataset, agentId, Number(params.get('limit'))) ||
    (previous && previous.revision !== page.revision) ||
    (page.next !== null && page.next === previous?.next) ||
    (dataset === 'releases' &&
      previous?.next &&
      (page.rows[0] as { version?: number })?.version !== Number(previous.next) - 1)
  )
    throw new LabClientError('READ_FAILED')
  return page
}
