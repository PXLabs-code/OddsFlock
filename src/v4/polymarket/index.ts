import type { WeeklySample } from '../evidence/model'
import type {
  Agent,
  DetailData,
  ReviewProgress,
  Period,
  RegistryAgent,
  RegistrySnapshot,
  Snapshot,
} from '../types'
import { measureClosed, rankAgents, type ClosedRow } from '../metrics'
import { addressOf, check, forAddress, history, openPositions, publicList, type Standing } from './fields'
import { walkClosed } from './closed'
import { limits, PublicReads, type Options, type Read } from './source'

const spans = {
  day: { days: 1, interval: '1d', fidelity: '1h' },
  week: { days: 7, interval: '1w', fidelity: '1h' },
  month: { days: 30, interval: '1m', fidelity: '1h' },
  all: { days: Infinity, interval: 'all', fidelity: '1d' },
} as const

// A comparison sample is not a registered strategy. It has no creator,
// registration date, social actions, or ownership claim.
function comparison(user: string, name = user): RegistryAgent {
  return {
    id: 'poly-' + user,
    name,
    description: '',
    polymarketAddress: user,
    creatorId: '',
    createdAt: 0,
    archivedAt: null,
    watchers: 0,
    intentCount: 0,
    intentMicro: 0,
    watching: false,
    myIntentMicro: 0,
  }
}

function rank(rows: Agent[]) {
  const scores = rankAgents(rows.filter((r) => r.archivedAt === null))
  return rows.map((row) => ({ ...row, ...scores.get(row.id) }))
}

export function createPolymarket(
  options: Options & { onSample?: (address: string, rows: ClosedRow[]) => void } = {},
) {
  const reads = new PublicReads(options)
  // Reuse one observation time within the public cache lifetime. The
  // registry clock still advances for writes and creation cooldowns.
  const anchors = new Map<Period, number>()
  function anchor(period: Period, asOf: number, cacheOnly = false) {
    const old = anchors.get(period)
    if (old !== undefined && old <= asOf && (asOf - old) * 1000 < limits.cacheMs) return old
    if (!cacheOnly) anchors.set(period, asOf)
    return asOf
  }

  async function measure(
    reader: Pick<PublicReads, 'read'>,
    user: string,
    period: Period,
    asOf: number,
    deadline: number,
  ) {
    const result = await walkClosed(reader, user, period, asOf, deadline, 'board')
    if (reader === reads && result.closed.reason === null && result.sample)
      options.onSample?.(user, result.sample)
    return result
  }

  async function inspectHistory(
    address: string,
    period: Period,
    asOf?: number,
    report?: (progress: ReviewProgress) => void,
  ) {
    check(Object.hasOwn(spans, period))
    asOf ??= anchor(period, Math.floor(reads.now() / 1000))
    const result = await walkClosed(
      reads,
      address,
      period,
      asOf,
      reads.now() + limits.deepBudgetMs,
      'deep',
      report,
    )
    return {
      address: addressOf(address),
      period,
      asOf,
      closed: result.closed,
      coverage: result.coverage,
      pages: result.pages,
      fetchedAt: result.at,
      cached: result.cached,
    }
  }

  async function getBoard(
    registry: RegistrySnapshot,
    period: Period,
    pin?: string,
    cacheOnly = false,
  ): Promise<Snapshot> {
    check(Object.hasOwn(spans, period))
    const pinned = pin ? addressOf(pin.slice(5)) : undefined
    if (pin) check(pin === 'poly-' + pinned)
    const { asOf, viewer } = registry
    const observedAt = anchor(period, asOf, cacheOnly)
    const reader = cacheOnly ? reads.cacheOnly() : reads
    const deadline = reads.deadline()
    const projection = new Map<string, ReturnType<typeof measure>>()
    async function describe(
      row: RegistryAgent,
      reference: boolean,
      official?: Read<Standing>,
    ): Promise<Agent> {
      const user = addressOf(row.polymarketAddress)
      let result = projection.get(user)
      if (!result) {
        result = measure(reader, user, period, observedAt, deadline)
        projection.set(user, result)
      }
      const [closed, standing] = await Promise.all([
        result.catch(() => null),
        official ??
          reader
            .read('leaderboard', { time_period: period, user }, deadline, (body) =>
              forAddress(body, user),
            )
            .catch(() => null),
      ])
      const account = standing?.value
      const source = !standing
        ? 'unavailable'
        : account?.pnlMicro == null
          ? 'unranked'
          : standing.cached || closed?.cached
            ? 'cached'
            : 'live'
      return {
        ...row,
        reference,
        coverage: closed?.coverage ?? null,
        closedPages: closed?.pages ?? null,
        listingActivity:
          reference || !closed?.sample
            ? null
            : {
                before: closed.sample.filter((r) => r.last_event_at <= row.createdAt).length,
                ...(row.disclosure && {
                  currentVersion: closed.sample.filter(
                    (r) =>
                      r.last_event_at > row.disclosure!.publishedAt &&
                      (row.archivedAt === null || r.last_event_at <= row.archivedAt),
                  ).length,
                }),
                after: closed.sample.filter(
                  (r) =>
                    r.last_event_at > row.createdAt &&
                    (row.archivedAt === null || r.last_event_at <= row.archivedAt),
                ).length,
              },
        name: reference ? account?.name || row.name : row.name,
        pnlMicro: account?.pnlMicro ?? null,
        platformRank: account?.platformRank ?? null,
        pnlRank: null,
        roiRank: null,
        source,
        closed: closed?.closed ?? measureClosed([], period, asOf, false),
        fetchedAt:
          standing && closed ? Math.min(standing.at, closed.at) : (standing?.at ?? closed?.at ?? null),
      }
    }

    const listing = reader
      .read('leaderboard', { time_period: period, limit: '10' }, deadline, publicList)
      .catch(() => null)
    const local = Promise.all(registry.agents.map((row) => describe(row, false)))
    const top = await listing
    const refs = top?.value ?? []
    const [agents, references, extra] = await Promise.all([
      local,
      Promise.all(
        refs.map((item) => describe(comparison(item.address, item.name), true, { ...top!, value: item })),
      ),
      pinned && !refs.some((item) => item.address === pinned)
        ? describe(comparison(pinned), true)
        : undefined,
    ])
    return {
      viewer,
      period,
      asOf,
      ...(cacheOnly && { cacheOnly: true as const }),
      agents: rank(agents),
      references: rank(references),
      referencesError: !top,
      ...(extra && { pinned: extra }),
    }
  }

  async function weekly(): Promise<WeeklySample> {
    const page = await reads.read(
      'leaderboard',
      { time_period: 'week', limit: '500' },
      reads.deadline(),
      (body) => publicList(body, 500),
    )
    return {
      asOf: page.at,
      rows: page.value.map((r) => ({ ...r, standing: r.pnlMicro === null ? 'unranked' : 'found' })),
    }
  }

  async function getDetail(address: string, period: Period): Promise<DetailData> {
    const user = addressOf(address)
    check(Object.hasOwn(spans, period))
    const { interval, fidelity } = spans[period]
    const deadline = reads.deadline()
    const [points, positions] = await Promise.all([
      reads
        .read('user-pnl', { user, interval, fidelity }, deadline, (body) =>
          history(body, user, spans[period], Math.floor(reads.now() / 1000)),
        )
        .catch(() => null),
      reads
        .read('positions', { user, status: 'OPEN', limit: '10' }, deadline, (body) =>
          openPositions(body, user),
        )
        .catch(() => null),
    ])
    const now = Math.floor(reads.now() / 1000)
    return {
      polymarketAddress: user,
      period,
      asOf: Math.min(points?.at ?? now, positions?.at ?? now),
      points: points?.value ?? null,
      positions: positions?.value ?? null,
    }
  }
  return { getBoard, getDetail, weekly, inspectHistory, takeStats: () => reads.takeStats() }
}

export const { getBoard, getDetail, weekly, inspectHistory } = createPolymarket()
