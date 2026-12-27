import type { TrailEntry } from '../../v4/evidence/model'
import { windowRelation } from '../../v4/evidence/trail'
import type { Reputation } from './model'

/** Only complete UTC windows strictly after publication count. A window
 * touching two versions never contributes to either version's evidence.
 * Multiple same-second releases can have a zero-duration interval. */
export function versionWindows(
  history: Pick<Reputation, 'releases' | 'archivedAt'>,
  samples: readonly TrailEntry[],
) {
  const { releases, archivedAt } = history
  return releases.map(({ version, publishedAt }, i) => {
    const end = i === 0 ? archivedAt : releases[i - 1].publishedAt
    const days = new Set<number>()
    let windows = 0,
      pnl = 0,
      roi = 0
    let earliest: number | null = null,
      latest: number | null = null
    const span = { reference: false, createdAt: publishedAt, archivedAt: end }
    for (const sample of samples) {
      if (windowRelation(sample, span) !== 'during') continue
      windows++
      days.add(Math.floor(sample.asOf / 86400))
      if (sample.pnlMicro !== null) pnl++
      if (sample.roiBps !== null) roi++
      earliest = earliest === null ? sample.asOf : Math.min(earliest, sample.asOf)
      latest = latest === null ? sample.asOf : Math.max(latest, sample.asOf)
    }
    return { version, start: publishedAt, end, windows, pnl, roi, days: days.size, earliest, latest }
  })
}
