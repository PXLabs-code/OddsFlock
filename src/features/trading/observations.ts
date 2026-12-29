import type { Fill } from '@/types/model'

// The occurrence number only addresses a displayed API observation. It must
// never be used as an execution ID, a paper signal or a new source of cost.
export function observations(input: Fill[]) {
  const seen = new Map<string, { first: Fill; count: number }>()
  return input.map((raw) => {
    const row = { ...raw }
    const group = seen.get(row.id)
    if (!group) {
      seen.set(row.id, { first: row, count: 1 })
    } else {
      group.first.ambiguous = row.ambiguous = true
      group.first.observation = 1
      row.observation = ++group.count
    }
    return row
  })
}

export const lineKey = (row: Fill) => (row.observation ? row.id + '@' + row.observation : row.id)
