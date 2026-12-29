import type { Verification } from '@/features/reconciliation/public-view'

// A single anonymous, same-origin GET can overlap hydration. The response
// must still pass all four scope, arithmetic, digest and freshness checks.
// No persisted cache and no ambient credentials, even on a returning visit.
let pending: { until: number; value: Promise<Verification[] | null> } | undefined
export function primeVerification() {
  const base = process.env.NEXT_PUBLIC_BASE_PATH || ''
  if (pending || document.hidden || location.pathname !== base + '/') return
  const value = fetch(base + '/api/v4/discover/?action=verification', {
    credentials: 'omit',
    cache: 'no-store',
    mode: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { 'X-OddsFlock': 'discover' },
  })
    .then((response) => (response.ok && response.status === 200 ? response.json() : null))
    .catch(() => null)
  pending = { until: performance.now() + 5000, value }
}
export function takeVerification() {
  const initial = pending
  pending = undefined
  return initial && initial.until > performance.now() ? initial.value : null
}
