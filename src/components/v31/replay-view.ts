import type { ReplayAgent } from '@/v31/replay/types'

// A return link can refer to a field of the selected simulation. It never
// contains typed search text, a wallet address or a user-provided redirect.
const fields = ['name', 'family', 'id'] as const
const orders = ['rank', 'samples', 'wins', 'returns'] as const
export const pageSize = 12
export const clearReplayView = { at: null, match: null, sort: null, shown: null, preview: null }
const one = (params: URLSearchParams, key: string) => {
  const values = params.getAll(key)
  return values.length === 1 ? values[0] : ''
}

export function readReplayView(params: URLSearchParams) {
  const shown = one(params, 'shown')
  const at = one(params, 'at')
  return {
    sort: orders.find((value) => value === one(params, 'sort')) ?? 'rank',
    limit: /^(24|36|48|60)$/.test(shown) ? Number(shown) : pageSize,
    match: fields.find((field) => field === one(params, 'match')),
    at: /^s\d{2}$/.test(at) ? at : '',
    preview: one(params, 'preview') === '1',
  }
}

export function replaySelection(agent: ReplayAgent, query: string, sort: string, limit: number) {
  const match = fields.find((field) => agent[field].toLowerCase() === query.trim().toLowerCase())
  return {
    match: match ?? null,
    sort: orders.find((value) => value !== 'rank' && value === sort) ?? null,
    shown: limit > pageSize ? String(limit) : null,
  }
}

export function replaySuffix(props: Record<string, string | null>) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(props)) if (value) params.set(key, value)
  return params.size ? '&' + params : ''
}

export function replayBack(id: string, params: URLSearchParams) {
  const { sort, limit, match, preview } = readReplayView(params)
  if (preview) return '?preview=1&at=' + id
  return (
    '?scope=internal&at=' +
    id +
    replaySuffix({
      sort: sort === 'rank' ? null : sort,
      match: match ?? null,
      shown: limit === pageSize ? null : String(limit),
    })
  )
}
