import type { Developer, Listing, PublicDataset } from './model'

// CSV has no trustworthy cell type. Quote every cell and neutralise
// spreadsheet formula prefixes after Unicode and whitespace normalisation.
// JSON exports retain the original names and descriptions.
export function csvCell(value: string | number | boolean | null) {
  if (value === null) return '""'
  let text = String(value)
  if (typeof value === 'string') {
    const normalized = value.normalize('NFKC')
    if (/^[\s\p{Cc}\p{Cf}]*[=+@-]/u.test(normalized) || /^[\t\n\r]/.test(normalized)) text = "'" + text
  }
  return '"' + text.replaceAll('"', '""') + '"'
}

type Cell = string | number | boolean | null
function table(columns: string[], rows: Cell[][]) {
  return '\uFEFF' + [columns, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

const fields = ['version', 'publishedAt', 'category', 'method', 'description', 'changes']
function release(row: Listing['release']) {
  return [row.version, row.publishedAt, row.category, row.method, row.description, row.changes]
}
export function releasesCsv(rows: PublicDataset['releases'][]) {
  return table(
    ['agentId', ...fields],
    rows.map((r) => [r.agentId, ...release(r)]),
  )
}
export function catalogCsv(rows: Listing[]) {
  return table(
    [
      'id',
      'name',
      'address',
      'developer',
      'createdAt',
      'archivedAt',
      'verified',
      'pendingQuestions',
      ...fields,
    ],
    rows.map((r) => [
      r.id,
      r.name,
      r.address,
      r.developer,
      r.createdAt,
      r.archivedAt,
      false,
      r.pendingQuestions,
      ...release(r.release),
    ]),
  )
}
export function developersCsv(rows: Developer[]) {
  return table(
    ['handle', 'alias', 'bio', 'updatedAt', 'live', 'archived'],
    rows.map((r) => [r.handle, r.alias, r.bio, r.updatedAt, r.live, r.archived]),
  )
}
