// Optional third input to reconcile-follow. An HTTP 204 on its own is never
// a successful scan. Correlate opaque server ids with exact private claim ids.
// Each account sees a cumulative snapshot: summing those would overcount reads.
const uuid = (s) =>
  typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s)
const natural = (n) => Number.isSafeInteger(n) && n >= 0
const scopes = ['activity', 'inventory', 'books']
const fields = ['requests', 'shared', 'sharedOk', 'expired', 'failed']
const empty = () =>
  Object.fromEntries(scopes.map((s) => [s, Object.fromEntries(fields.map((k) => [k, 0]))]))
function merge(maximum, stats) {
  if (
    !stats ||
    !scopes.every((s) => {
      const row = stats[s]
      return (
        fields.every((k) => natural(row?.[k])) && row.sharedOk <= row.shared && row.failed <= row.requests
      )
    })
  )
    return false
  for (const s of scopes) for (const k of fields) maximum[s][k] = Math.max(maximum[s][k], stats[s][k])
  return true
}
function summary(values) {
  values.sort((a, b) => a - b)
  const p = (q) => values[Math.ceil(values.length * q) - 1] ?? null
  return { n: values.length, min: values[0] ?? null, p50: p(0.5), p95: p(0.95), max: p(1) }
}

// Separate evidence about subsequent work from the original open claims.
// A later receipt belongs only to its own claim, even if several earlier
// leases expired before it. Never synthesize a result for those leases.
export function leaseFollowUp(claims, open, results, conflicting) {
  const totals = {
    openClaims: open.size,
    withoutMatch: open.size,
    explicit: 0,
    possibleRenewal: 0,
    timingOnly: 0,
    laterScanned: 0,
    laterFailed: 0,
    distinctResults: 0,
  }
  if (conflicting || !open.size) return totals
  const pending = new Set(open.values())
  const later = new Map()
  const counted = new Set()
  for (let i = claims.length - 1; i >= 0; i--) {
    const c = claims[i]
    const key = c.revision + '/' + c.due
    if (results.has(c)) later.set(key, c)
    if (!pending.has(c)) continue
    const next = later.get(key)
    if (!next || next.claimed < c.lease) continue
    // With intervening claims the marker may refer to another lease.
    // A renewal can extend the initially logged deadline without a receipt.
    if (claims[i + 1] !== next || !Object.hasOwn(next, 'recoveredLease')) totals.timingOnly++
    else if (next.recoveredLease === c.lease) totals.explicit++
    else totals.possibleRenewal++
    totals.withoutMatch--
    if (results.get(next) === 'SCANNED') totals.laterScanned++
    else totals.laterFailed++
    counted.add(next)
  }
  totals.distinctResults = counted.size
  return totals
}

export function reconcileClock(lines, slots, client) {
  const issues = new Set()
  const pulses = new Map()
  const service = new Map()
  const reads = empty()
  const startGaps = [],
    delays = [],
    durations = [],
    coverage = []
  let started = null,
    ended = false,
    segments = 0,
    priorAttempts = 0,
    priorFailures = 0,
    priorMissed = 0,
    lastStart,
    lastAt = 0,
    attempts = 0,
    failures = 0,
    missed = 0
  for (const l of lines) {
    // A release handoff can concatenate complete clock process logs verbatim.
    // Each resets only its own counters. Retain the global start gap, monotonic
    // order and unique pulse ids across all segments.
    if (ended && l.event === 'clock_start') {
      ended = false
      priorAttempts = attempts
      priorFailures = failures
      priorMissed = missed
    }
    if (ended || !natural(l.at) || l.at < lastAt) issues.add('CLOCK_ORDER')
    lastAt = l.at
    if (l.event === 'clock_start') {
      attempts++
      if (started !== null || l.attempt !== attempts - priorAttempts) issues.add('CLOCK_SEQUENCE')
      if (lastStart) startGaps.push(l.at - lastStart)
      started = lastStart = l.at
    } else if (l.event === 'clock_result') {
      if (
        started === null ||
        l.attempt !== attempts - priorAttempts ||
        !natural(l.elapsedMs) ||
        Math.abs(l.at - started - l.elapsedMs) > 1500 ||
        !natural(l.skipped)
      )
        issues.add('CLOCK_SEQUENCE')
      if (l.ok === true && l.status === 204 && uuid(l.pulseId)) {
        if (service.has(l.pulseId)) issues.add('DUPLICATE_ID')
        service.set(l.pulseId, { from: started, to: l.at })
      } else {
        failures++
        if (l.ok !== false) issues.add('CLOCK_RESULT')
      }
      if (natural(l.skipped)) missed += l.skipped
      if (natural(l.elapsedMs)) durations.push(l.elapsedMs)
      started = null
    } else if (l.event === 'clock_end') {
      ended = true
      segments++
      if (
        attempts <= priorAttempts ||
        l.interrupted !== false ||
        l.attempts !== attempts - priorAttempts ||
        l.failures !== failures - priorFailures ||
        l.missed !== missed - priorMissed ||
        started !== null
      )
        issues.add('CLOCK_TERMINAL')
    } else issues.add('CLOCK_EVENT')
  }
  if (!ended || !attempts) issues.add('CLOCK_INCOMPLETE')
  const wakes = { 'account-get': 0, 'paper-clock': 0, server: 0, unknown: 0 }
  let firstFollow = Infinity,
    lastStop = 0,
    matched = 0,
    committed = 0,
    claimed = 0,
    missingStats = 0
  for (const slot of slots) {
    if (slot.errors.has('CLAIM_RECOVERY')) issues.add('CLAIM_RECOVERY')
    let lastClaim,
      first = true
    const used = new Set()
    for (const e of Array.from(slot.events.values()).sort((a, b) => a.id - b.id)) {
      if (e.kind === 'FOLLOW') firstFollow = Math.min(firstFollow, e.recorded)
      if (e.kind === 'STOPPED') lastStop = Math.max(lastStop, e.recorded)
      const claim = e.kind === 'CLAIMED'
      if (!claim && !['SCANNED', 'FAILED', 'LOST'].includes(e.kind)) continue
      const c = claim ? e.payload : e.payload.claim
      if (claim) {
        claimed++
        const wake = Object.hasOwn(wakes, c.wake) ? c.wake : 'unknown'
        wakes[wake]++
        if (wake !== 'paper-clock') issues.add('NON_SERVICE_WAKE')
        if (first) {
          coverage.push(c.claimed - c.due)
          first = false
        }
        if (lastClaim && c.claimed < lastClaim) issues.add('CLAIM_ORDER')
        lastClaim = c.claimed
        delays.push(c.claimed - c.due)
        if (used.has(c.pulseId)) issues.add('REPEATED_CLAIM')
        used.add(c.pulseId)
      }
      const id = c.pulseId
      if (!uuid(id)) {
        issues.add('MISSING_ID')
        continue
      }
      if (!pulses.has(id)) pulses.set(id, { claims: 0, results: 0, reads: empty(), wokenAt: c.wokenAt })
      const p = pulses.get(id)
      if (p.wokenAt !== c.wokenAt) issues.add('CLOCK_TIME')
      if (claim) {
        p.claims++
        const clock = service.get(id)
        if (clock && c.wake === 'paper-clock') {
          if (c.wokenAt * 1000 < clock.from - 5000 || e.recorded * 1000 > clock.to + 5000)
            issues.add('CLOCK_TIME')
          else matched++
        }
      } else {
        p.results++
        if (e.kind === 'SCANNED') committed++
        if (!merge(p.reads, e.payload.reads)) missingStats++
      }
    }
  }
  let joined = 0
  const sizes = []
  for (const [id, p] of pulses) {
    if (service.has(id)) joined++
    if (!p.claims || p.claims > 100 || p.claims !== p.results) issues.add('PULSE_SIZE')
    sizes.push(p.claims)
    for (const s of scopes) for (const k of fields) reads[s][k] += p.reads[s][k]
  }
  if (missingStats) issues.add('READ_STATS')
  const requests = client.filter((l) => l.action === 'REQUEST')
  const manual = requests.filter((l) => l.operation === 'pulse').length
  const visits = requests.filter(
    (l) =>
      l.operation === 'account-get' ||
      (l.operation === 'confirm-session' && (!natural(l.at) || l.at >= firstFollow * 1000)),
  ).length
  if (manual || visits || client.some((l) => l.action === 'VISITED')) issues.add('CLIENT_WAKE')
  if (matched !== claimed) issues.add('UNATTRIBUTED_CLAIM')
  if (!claimed || !committed) issues.add('NO_COMMIT')
  // This is a correlation report, independent of the ledger and the two
  // channels' coverage, timeliness, failures and public-observer evidence.
  return {
    segments,
    attempts,
    failures,
    missed,
    accepted: service.size,
    withClaims: joined,
    withoutCohortClaims: service.size - joined,
    manual,
    visits,
    wakes,
    claimed,
    committed,
    matched,
    missingStats,
    serviceErrors: [...issues],
    matchedAllClaims: !!claimed && matched === claimed,
    firstFollow: Number.isFinite(firstFollow) ? firstFollow : null,
    lastStop: lastStop || null,
    startGapMs: summary(startGaps),
    elapsedMs: summary(durations),
    claimsPerPulse: summary(sizes),
    firstDelaySeconds: summary(coverage),
    claimDelaySeconds: summary(delays),
    reads,
  }
}
