import { primeVerification } from './features/dashboard/initial-verification'

// Failure to start a speculative public read must never prevent the app
// from loading. The normal component performs its own read in that case.
try {
  primeVerification()
} catch {
  // A missing browser capability only disables prefetch.
}
