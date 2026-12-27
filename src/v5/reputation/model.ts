// Declarations and review requests in the local lab. A declaration can
// never assert that a controller, operator, or return has been verified.
export const categories = ['unspecified', 'sports', 'politics', 'crypto', 'events', 'other'] as const
export const methods = ['undeclared', 'manual', 'assisted', 'automated'] as const
export type Category = (typeof categories)[number]
export type Method = (typeof methods)[number]
export type Release = {
  version: number
  publishedAt: number
  category: Category
  method: Method
  description: string
  changes: string
}
export type Disclosure = Omit<Release, 'description' | 'changes'> & {
  outstanding: number
  events: number
}

// Structured questions, never raw wallet proofs, allegations or uploads.
// Trading in the same direction is deliberately not a reason.
export const questions = {
  control: ['controller_conflict', 'profile_mismatch'],
  operation: ['manual_overlap', 'missing_run_log'],
  attribution: ['prior_history', 'mixed_versions'],
  affiliation: ['missing_disclosure', 'shared_operator'],
} as const
export const replies = ['contested', 'needs_context', 'updated_statement'] as const
export type Topic = keyof typeof questions
export type Ground = (typeof questions)[Topic][number]
export type Answer = (typeof replies)[number]
export type ReviewEvent = { at: number; actor: 'reporter' | 'publisher' } & (
  | { action: 'open'; reason: Ground }
  | { action: 'answer'; reason: Answer }
  | { action: 'refer' | 'withdraw'; reason: null }
)
export type Review = {
  id: string
  version: number
  topic: Topic
  mine: boolean
  events: ReviewEvent[]
}
export type Reputation = {
  schema: 'oddsflock.reputation.v1'
  agentId: string
  asOf: number
  archivedAt: number | null
  releases: Release[] // most recent declaration first
  reviews: Review[]
}
export type Publish = {
  kind: 'publish'
  agentId: string
  expected: number
} & Omit<Release, 'version' | 'publishedAt'>
export type OpenReview = {
  kind: 'question'
  agentId: string
  version: number
  topic: Topic
  reason: Ground
}
export type UpdateReview = { agentId: string; caseId: string; expected: number } & (
  | { kind: 'answer'; reason: Answer }
  | { kind: 'refer' | 'withdraw' }
)
export type ReputationCommand = Publish | OpenReview | UpdateReview

export function reviewState(events: readonly ReviewEvent[]) {
  const has = (action: ReviewEvent['action']) => events.some((e) => e.action === action)
  const withdrawn = has('withdraw')
  const referred = has('refer')
  const answered = has('answer')
  return {
    withdrawn,
    referred,
    answered,
    // Withdrawing a report does not erase an outstanding independent review.
    outstanding: referred || !withdrawn,
  }
}
