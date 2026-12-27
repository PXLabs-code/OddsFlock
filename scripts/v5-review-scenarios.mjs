// Synthetic review policy examples for issue #8. No product imports,
// signature processing, real identities, storage or status-changing action.
// All times are offsets from the start of a fictional exercise.
const actors = ['author', 'challenger', 'reviewer-a', 'reviewer-b']
const reviewers = actors.slice(2)
const time = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 100_000
const boolean = (v) => typeof v === 'boolean'

function shape(row, fields) {
  return (
    !!row &&
    typeof row === 'object' &&
    !Array.isArray(row) &&
    Object.keys(row).length === fields.length &&
    fields.every((key) => Object.hasOwn(row, key))
  )
}

export function example() {
  return {
    asOf: 100,
    listed: 5,
    released: 20,
    retired: null,
    proof: { source: 'provider', bound: true, singleUse: true, checked: 30, expires: 120, revoked: null },
    operator: {
      versionMatches: true,
      preTradeLog: true,
      sampleMatches: true,
      checked: 40,
      expires: 110,
      revoked: null,
    },
    related: {
      sameDirection: false,
      sameOperator: false,
      disclosed: false,
      overlap: false,
      conflictingControl: false,
    },
    first: { reviewer: 'reviewer-a', decided: 50 },
    challenge: null,
  }
}

function valid(row) {
  if (
    !shape(row, [
      'asOf',
      'listed',
      'released',
      'retired',
      'proof',
      'operator',
      'related',
      'first',
      'challenge',
    ])
  )
    return false
  const { asOf, listed, released, retired, proof, operator, related, first, challenge } = row
  if (
    !time(asOf) ||
    !time(listed) ||
    !time(released) ||
    listed > released ||
    released > asOf ||
    (retired !== null && (!time(retired) || retired < released || retired > asOf))
  )
    return false
  if (
    !shape(proof, ['source', 'bound', 'singleUse', 'checked', 'expires', 'revoked']) ||
    !['provider', 'screenshot', 'claim', 'missing'].includes(proof.source) ||
    !boolean(proof.bound) ||
    !boolean(proof.singleUse)
  )
    return false
  if (
    !shape(operator, [
      'versionMatches',
      'preTradeLog',
      'sampleMatches',
      'checked',
      'expires',
      'revoked',
    ]) ||
    !boolean(operator.versionMatches) ||
    !boolean(operator.preTradeLog) ||
    !boolean(operator.sampleMatches)
  )
    return false
  for (const item of [proof, operator]) {
    if (
      !time(item.checked) ||
      !time(item.expires) ||
      item.checked >= item.expires ||
      (item.revoked !== null &&
        (!time(item.revoked) || item.revoked < item.checked || item.revoked > asOf))
    )
      return false
  }
  if (
    !shape(related, ['sameDirection', 'sameOperator', 'disclosed', 'overlap', 'conflictingControl']) ||
    !Object.values(related).every(boolean)
  )
    return false
  if (!shape(first, ['reviewer', 'decided']) || !actors.includes(first.reviewer) || !time(first.decided))
    return false
  if (challenge === null) return true
  if (
    !shape(challenge, ['raised', 'reviewer', 'decided', 'outcome']) ||
    !time(challenge.raised) ||
    challenge.raised < released ||
    challenge.raised > asOf
  )
    return false
  if (challenge.outcome === 'pending') return challenge.reviewer === null && challenge.decided === null
  return (
    ['upheld', 'revoked', 'corrected'].includes(challenge.outcome) &&
    actors.includes(challenge.reviewer) &&
    time(challenge.decided) &&
    challenge.decided >= challenge.raised
  )
}

/** Report hypothetical earliest evidence times. An empty reasons list has
 * no effect in the lab. No review badge can be issued from this module. */
export function examine(scenario) {
  if (!valid(scenario))
    return {
      synthetic: true,
      reasons: ['invalid_scenario'],
      controlFrom: null,
      operationFrom: null,
      attributableFrom: null,
    }
  const { asOf, released, retired, proof, operator, first, challenge, related } = scenario
  const reasons = []
  const unavailable = (record) =>
    record.checked > asOf || record.expires <= asOf || record.revoked !== null
  if (proof.source !== 'provider' || !proof.bound || !proof.singleUse) reasons.push('control_unproven')
  if (unavailable(proof)) reasons.push('control_not_current')
  if (related.conflictingControl) reasons.push('conflicting_control')
  const controlFrom = reasons.length ? null : Math.max(proof.checked, scenario.listed)

  const automated = operator.preTradeLog && operator.versionMatches && operator.sampleMatches
  if (!automated) reasons.push('operation_unproven')
  if (unavailable(operator)) reasons.push('operation_not_current')
  if (operator.checked < released) reasons.push('wrong_version_window')
  const operationFrom =
    automated && !unavailable(operator) && operator.checked >= released ? operator.checked : null

  // Same-direction trading alone supplies no link or finding of misconduct.
  if (related.sameOperator && !related.disclosed) reasons.push('link_not_disclosed')
  if (related.overlap) reasons.push('unseparated_history')
  if (retired !== null) reasons.push('archived')
  if (!reviewers.includes(first.reviewer)) reasons.push('first_review_conflict')
  if (first.decided > asOf || first.decided < Math.max(proof.checked, operator.checked, released))
    reasons.push('first_review_not_current')

  let since = first.decided
  if (challenge) {
    if (challenge.outcome === 'pending') reasons.push('appeal_pending')
    else {
      if (!reviewers.includes(challenge.reviewer) || first.reviewer === challenge.reviewer)
        reasons.push('independent_review_required')
      if (challenge.decided > asOf || challenge.decided < first.decided)
        reasons.push('appeal_not_current')
      if (challenge.outcome === 'revoked') reasons.push('revoked_on_review')
      if (challenge.outcome === 'corrected') reasons.push('new_declaration_required')
      since = Math.max(since, challenge.decided)
    }
  }
  return {
    synthetic: true,
    controlFrom,
    operationFrom,
    reasons,
    attributableFrom: reasons.length ? null : since,
  }
}
