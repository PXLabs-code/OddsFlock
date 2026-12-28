export type Period = 'day' | 'week' | 'month' | 'all'
export type Position = {
  // The OPEN query can also return holdings awaiting redemption.
  status: 'OPEN' | 'REDEEMABLE' | 'REDEEMABLE_LOST' | 'MERGEABLE'
  title: string
  outcome: string
  slug: string | null // event_slug
  size: number
  valueMicro: number
  pnlMicro: number | null
}
