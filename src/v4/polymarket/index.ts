import type { Agent, DetailData, Period, RegistryAgent, RegistrySnapshot, Snapshot } from '../types'
import { measureClosed, rankAgents, type ClosedRow } from '../metrics'
import {
  addressOf,
  check,
  closedPage,
  forAddress,
  history,
  openPositions,
  publicList,
  type Standing,
} from './fields'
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
  async function measure(user: string, period: Period, asOf: number, deadline: number) {
    const start = asOf - spans[period].days * 86400
    const seen = new Set<string>()
    const rows: ClosedRow[] = []
    let before = Infinity
    let cursor: string | null = null
    let at = Infinity
    let cached = false
    // A truncated page is not the whole portfolio. Re-send user and original
    // sort arguments with the opaque cursor on each page.
    for (let n = 0; n < limits.pages; n++) {
      const params: Record<string, string> = {
        user,
        status: 'CLOSED',
        sort_by: 'TIMESTAMP',
        sort_direction: 'DESC',
        limit: '100',
      }
      if (cursor) params.cursor = cursor
      const page = await reads.read('positions', params, deadline, (body) => closedPage(body, user))
      at = Math.min(at, page.at)
      cached ||= page.cached
      for (const row of page.value.rows) {
        check(row.last_event_at <= before)
        before = row.last_event_at
        rows.push(row)
      }
      cursor = page.value.cursor
      if (!cursor || before <= start) {
        const closed = measureClosed(rows, period, asOf, true)
        const sample = rows.filter((r) => r.last_event_at > start && r.last_event_at <= asOf)
        if (closed.reason === null) options.onSample?.(user, sample)
        return { pages: n + 1, closed, at, cached, sample: closed.reason === 'invalid' ? null : sample }
      }
      check(!seen.has(cursor))
      seen.add(cursor)
    }
    return {
      pages: limits.pages,
      closed: measureClosed([], period, asOf, false),
      at,
      cached,
      sample: null,
    }
  }

  async function getBoard(registry: RegistrySnapshot, period: Period, pin?: string): Promise<Snapshot> {
    check(Object.hasOwn(spans, period))
    const pinned = pin ? addressOf(pin.slice(5)) : undefined
    if (pin) check(pin === 'poly-' + pinned)
    const { asOf, viewer } = registry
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
        result = measure(user, period, asOf, deadline)
        projection.set(user, result)
      }
      const [closed, standing] = await Promise.all([
        result.catch(() => null),
        official ??
          reads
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
        closedPages: closed?.pages ?? null,
        listingActivity:
          reference || !closed?.sample
            ? null
            : {
                before: closed.sample.filter((r) => r.last_event_at <= row.createdAt).length,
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

    const listing = reads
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
      agents: rank(agents),
      references: rank(references),
      referencesError: !top,
      ...(extra && { pinned: extra }),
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
  return { getBoard, getDetail, takeStats: () => reads.takeStats() }
}

export const { getBoard, getDetail } = createPolymarket()
