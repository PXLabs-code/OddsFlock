// Some mobile browsers support AbortController but lack AbortSignal.any.
// Keep both the deadline and cancellation on navigation or target change.
export function requestSignal(parent: AbortSignal | undefined, ms: number): AbortSignal {
  if (parent?.aborted) return parent
  if (typeof AbortSignal.timeout === 'function') {
    if (!parent) return AbortSignal.timeout(ms)
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([parent, AbortSignal.timeout(ms)])
  }
  const controller = new AbortController()
  function cancel() {
    clearTimeout(timer)
    parent?.removeEventListener('abort', cancel)
    controller.abort()
  }
  const timer = setTimeout(cancel, ms)
  parent?.addEventListener('abort', cancel, { once: true })
  return controller.signal
}
