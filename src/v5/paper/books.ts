import type { Viewer } from '../../v4/types'
import type { Checkpoint, JournalEntry, PaperLedger, PaperRules, paperVersion } from './model'

export type BookMode = 'replay' | 'forward'
export type BookStatus = 'active' | 'complete' | 'stopped' | 'limited'
export const bookLimits = { active: 8, books: 32, steps: 1000, signals: 20000, page: 50 } as const
export type BookCommand =
  | ({ kind: 'paper.create'; mode: BookMode; source: string; riskAccepted: true } & PaperRules)
  | { kind: 'paper.advance' | 'paper.stop'; id: string; revision: number }
  | { kind: 'paper.remove'; id: string; revision: number; confirmed: true }
export type Book = {
  id: string
  version: typeof paperVersion
  source: string
  mode: BookMode
  status: BookStatus
  revision: number
  createdAt: number
  updatedAt: number
  start: number // exclusive
  end: number | null // inclusive for fixed replays
  rules: PaperRules
  ledger: PaperLedger
}
export type BookCard = Pick<
  Book,
  'id' | 'source' | 'mode' | 'status' | 'revision' | 'createdAt' | 'updatedAt'
> &
  Pick<PaperLedger, 'cursor' | 'signals' | 'fills' | 'equityMicro' | 'returnBps'>
export type BookLine = JournalEntry & { seq: number }
export type BookView = Book & {
  history: Checkpoint[]
  recent: BookLine[]
  before: number | null
}
export type Bookshelf = {
  viewer: Viewer
  at: number
  books: BookCard[]
  selected: BookView | null
}
export type PaperArchive = {
  schema: 'oddsflock.paper.v1'
  simulated: true
  asOf: number
  book: Book
  history: Checkpoint[]
  journal: BookLine[]
}
export function validBookId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
  )
}
export function bounds(ledger: PaperLedger) {
  if (ledger.equityMicro !== null) return null
  const priced = ledger.positions.reduce((n, p) => n + (p.mark?.netMicro ?? 0), ledger.cashMicro)
  const missing = ledger.positions.filter((p) => p.mark === null)
  const upper = missing.reduce((n, p) => n + p.sizeMicro, priced)
  // A scenario range at 0 and 1 per unpriced share. This ignores coupling
  // between mutually exclusive outcomes, and does not claim a sale price.
  if (!Number.isSafeInteger(upper)) return null
  return { count: missing.length, lowerMicro: priced, upperMicro: upper }
}
