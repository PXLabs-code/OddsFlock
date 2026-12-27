// Shared by the browser and the example consumer. Unknown keys fail closed
// so a future private projection cannot be silently exported as catalog v1.
const id = (v) => typeof v === 'string' && /^[a-z0-9-]{1,64}$/.test(v)
const label = (v) => typeof v === 'string' && v.length <= 400
const integer = (v) => Number.isSafeInteger(v) && v >= 0
const handle = (v) => v === 'maker-01' || v === 'maker-02'
const publication = ['version', 'publishedAt', 'category', 'method', 'description', 'changes']
function shape(row, keys) {
  return (
    !!row &&
    typeof row === 'object' &&
    !Array.isArray(row) &&
    Object.keys(row).length === keys.length &&
    keys.every((k) => Object.hasOwn(row, k))
  )
}

function release(r) {
  return (
    integer(r.version) &&
    r.version > 0 &&
    integer(r.publishedAt) &&
    ['unspecified', 'sports', 'politics', 'crypto', 'events', 'other'].includes(r.category) &&
    ['undeclared', 'manual', 'assisted', 'automated'].includes(r.method) &&
    label(r.description) &&
    label(r.changes)
  )
}

function rowKey(row, dataset, agentId) {
  if (dataset === 'developers') {
    if (
      !shape(row, ['handle', 'alias', 'bio', 'updatedAt', 'live', 'archived']) ||
      !handle(row.handle) ||
      !integer(row.live) ||
      !integer(row.archived)
    )
      return null
    if (
      row.alias === null
        ? row.bio !== null || row.updatedAt !== null
        : !label(row.alias) || !label(row.bio) || !integer(row.updatedAt)
    )
      return null
    return row.handle
  }
  if (dataset === 'releases') {
    if (
      !shape(row, ['agentId', ...publication]) ||
      !id(agentId) ||
      row.agentId !== agentId ||
      !release(row)
    )
      return null
    return String(row.version)
  }
  if (
    dataset !== 'catalog' ||
    !shape(row, [
      'id',
      'name',
      'developer',
      'address',
      'createdAt',
      'archivedAt',
      'verified',
      'pendingQuestions',
      'release',
    ]) ||
    !id(row.id) ||
    !label(row.name) ||
    !handle(row.developer) ||
    typeof row.address !== 'string' ||
    !/^0x[0-9a-f]{40}$/.test(row.address) ||
    /^0x0{40}$/.test(row.address) ||
    !integer(row.createdAt) ||
    row.verified !== false ||
    !integer(row.pendingQuestions) ||
    !shape(row.release, publication) ||
    !release(row.release) ||
    row.release.publishedAt < row.createdAt ||
    (row.archivedAt !== null && (!integer(row.archivedAt) || row.archivedAt < row.release.publishedAt))
  )
    return null
  return row.id
}

export function catalogPageMatches(page, dataset, agentId, limit) {
  if (
    !shape(page, ['schema', 'dataset', 'local', 'asOf', 'revision', 'next', 'rows']) ||
    page.schema !== 'oddsflock.catalog.v1' ||
    page.local !== true ||
    page.dataset !== dataset ||
    !['catalog', 'developers', 'releases'].includes(dataset) ||
    typeof page.revision !== 'string' ||
    !/^[0-9a-f]{64}$/.test(page.revision) ||
    !integer(page.asOf) ||
    !Array.isArray(page.rows) ||
    !integer(limit) ||
    limit < 1 ||
    limit > 50 ||
    page.rows.length > limit
  )
    return false
  if (dataset === 'releases' ? !id(agentId) : agentId !== undefined) return false
  const seen = new Set()
  let previous = null
  for (const row of page.rows) {
    const key = rowKey(row, dataset, agentId)
    if (!key || seen.has(key)) return false
    if (dataset === 'releases' && previous !== null && Number(key) !== Number(previous) - 1) return false
    previous = key
    seen.add(key)
  }
  if (dataset === 'releases' && (previous === null || Number(previous) > 1 !== (page.next !== null)))
    return false
  return page.next === null || (page.rows.length === limit && page.next === previous)
}
