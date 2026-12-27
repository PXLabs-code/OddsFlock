import { PublicReads } from '../polymarket/source'
import { publicList, type Standing } from '../polymarket/fields'
import { walkClosed } from '../polymarket/closed'
import { scanFields, type Observation, type Round } from './model'
import { cohortSize, type EvidenceStore } from './store'

const groups = 20

// Use the same five hundred addresses across rounds, even after they
// leave the provider's top 1,000. Visit every twentieth initial row in
// each round to span the ranking while bounding reads to 25 x 5 pages.
export async function collectRound(store: EvidenceStore, reader: PublicReads) {
  const previous = store.latest()
  const seq = (previous?.seq ?? -1) + 1
  const start = Math.floor(reader.now() / 1000)
  if (previous && start - previous.started < 3600) throw Error('ROUND_TOO_SOON')
  reader.takeStats()
  const board = await reader
    .read('leaderboard', { time_period: 'week', limit: '1000' }, reader.deadline(), (body) =>
      publicList(body, 1000),
    )
    .catch(() => null)
  const selected = previous ? store.members() : board?.value.slice(0, cohortSize).map((r) => r.address)
  if (selected?.length !== cohortSize) throw Error('NO_INITIAL_COHORT')
  const byAddress = new Map<string, Standing>(board?.value.map((r) => [r.address, r]))
  const rows: Observation[] = selected.map((address) => {
    const standing = byAddress.get(address)
    return {
      address,
      period: 'week',
      asOf: start,
      fetchedAt: board?.at ?? null,
      standing: !board
        ? 'unavailable'
        : !standing
          ? 'not_seen'
          : standing.pnlMicro === null
            ? 'unranked'
            : 'found',
      pnlMicro: standing?.pnlMicro ?? null,
      platformRank: standing?.platformRank ?? null,
      ...scanFields(undefined),
    }
  })
  // Each address has a fresh deadline. Only two walks run concurrently.
  async function lane(laneId: number) {
    for (let i = (seq % groups) + laneId * groups; i < rows.length; i += 2 * groups) {
      const row = rows[i]
      const scan = await walkClosed(reader, row.address, 'week', start, reader.deadline(), 'board').catch(
        () => null,
      )
      Object.assign(row, scanFields(scan))
      if (scan) row.fetchedAt = Math.min(scan.at, row.fetchedAt ?? Infinity)
    }
  }
  if (board) await Promise.all([lane(0), lane(1)])
  const stats = reader.takeStats()
  const round: Round = {
    seq,
    started: start,
    finished: Math.floor(reader.now() / 1000),
    returned: board?.value.length ?? null,
    requests: stats.requests,
    positionReads: stats.positions,
    failures: stats.failures,
    throttled: stats.http429,
    peak: stats.peak,
    decodedBytes: stats.decodedBytes,
  }
  store.recordRound(round, rows)
  return round
}
