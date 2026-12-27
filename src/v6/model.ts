import type { Viewer } from '../v4/types'
import type { Release } from '../v5/reputation/model'

export type Handle = 'maker-01' | 'maker-02'
export function handleOf(viewer: Viewer): Handle {
  return viewer === 'demo-a' ? 'maker-01' : 'maker-02'
}
export type Developer = {
  handle: Handle
  alias: string | null
  bio: string | null
  updatedAt: number | null
  live: number
  archived: number
}
export type Listing = {
  id: string
  name: string
  address: string
  developer: Handle
  createdAt: number
  archivedAt: number | null
  verified: false
  release: Release
  pendingQuestions: number
}

export type Subscription = {
  id: string
  agentId: string
  subscribedAt: number
  sinceVersion: number
  readThrough: number
}
export type MarketDesk = {
  viewer: Viewer
  at: number
  handle: Handle
  profileRevision: number
  developers: Developer[]
  listings: Listing[]
  subscriptions: Subscription[]
}

export type MarketCommand =
  | { kind: 'market.profile'; expected: number; alias: string; bio: string }
  | { kind: 'market.clear'; expected: number }
  | { kind: 'market.subscribe'; agentId: string; version: number }
  | { kind: 'market.unsubscribe'; agentId: string; subscriptionId: string }
  | { kind: 'market.read'; agentId: string; subscriptionId: string; through: number }

export type PublicDataset = {
  catalog: Listing
  developers: Developer
  releases: Release & { agentId: string }
}
export type Dataset = keyof PublicDataset
export type DataQuery = {
  dataset: Dataset
  agentId?: string
  after?: string
  limit: number
  revision?: string
}
export type CatalogPage<T extends Dataset = Dataset> = {
  schema: 'oddsflock.catalog.v1'
  dataset: T
  local: true
  asOf: number
  revision: string
  next: string | null
  rows: PublicDataset[T][]
}

export function unread(listing: Listing, subscription: Subscription) {
  return subscription.agentId === listing.id
    ? Math.max(0, listing.release.version - subscription.readThrough)
    : 0
}
