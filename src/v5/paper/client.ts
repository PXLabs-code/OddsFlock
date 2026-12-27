import { localJson, LabClientError } from '../../v4/client'
import type { Viewer } from '../../v4/types'
import { type BookCommand, type Bookshelf, type PaperArchive, validBookId } from './books'

function checkShelf(value: Bookshelf, viewer: Viewer, reason: string, id?: string) {
  if (
    value?.viewer !== viewer ||
    !Array.isArray(value.books) ||
    value.books.some((b) => !validBookId(b.id)) ||
    (value.selected !== null &&
      (!validBookId(value.selected?.id) || !Array.isArray(value.selected.recent))) ||
    (id && value.selected?.id !== id)
  )
    throw new LabClientError(reason)
  return value
}
export async function readBooks(viewer: Viewer, id?: string, before?: number, signal?: AbortSignal) {
  const query = new URLSearchParams({ viewer, paper: id ?? 'books' })
  if (before !== undefined) query.set('before', String(before))
  const data = await localJson(query, undefined, signal)
  return checkShelf(data?.paper, viewer, 'READ_FAILED', id)
}
export async function sendBook(viewer: Viewer, command: BookCommand, requestId: string) {
  const data = await localJson(new URLSearchParams(), { viewer, command, requestId })
  return checkShelf(data?.paper, viewer, 'RESULT_UNKNOWN')
}
export async function exportBook(
  viewer: Viewer,
  id: string,
  revision: number,
  signal?: AbortSignal,
): Promise<PaperArchive> {
  const query = new URLSearchParams({ viewer, paper: id, export: '1', revision: String(revision) })
  const data = await localJson(query, undefined, signal)
  const a = data?.archive
  if (
    a?.schema !== 'oddsflock.paper.v1' ||
    a.simulated !== true ||
    a.book?.id !== id ||
    a.book.revision !== revision ||
    !Array.isArray(a.journal)
  )
    throw new LabClientError('READ_FAILED')
  return a
}
