import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isViewer, RegistryError, requireRegistry as accept, transaction } from '../../v4/registry'
import { PublicReads } from '../../v4/polymarket/source'
import type { Viewer } from '../../v4/types'
import { checkLedger, ensure, newLedger } from './accounting'
import { advance, freeze } from './engine'
import { paperLimits, paperVersion, type PaperStep, type Checkpoint } from './model'
import { PaperReadError, readPaperFrame } from './trades'
import { parseBookCommand } from './commands'
import {
  type Book,
  type BookView,
  type BookLine,
  type BookCard,
  type BookCommand,
  type Bookshelf,
  type PaperArchive,
  validBookId,
  bookLimits,
} from './books'

type Config = { path?: string; clock?: () => number; reader?: PublicReads }
type Row = Omit<Book, 'rules' | 'ledger'> & { rules: string; ledger: string }

function pathOf() {
  const parent = process.env.ODDSFLOCK_LAB_DB
  return (
    process.env.ODDSFLOCK_PAPER_DB ||
    (parent
      ? parent === ':memory:'
        ? parent
        : parent + '.paper.sqlite'
      : join(process.cwd(), '.px-lab', 'oddsflock-paper.sqlite'))
  )
}
function connect(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    db.exec(
      'PRAGMA busy_timeout=2000;PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;PRAGMA synchronous=FULL;PRAGMA secure_delete=ON',
    )
    transaction(db, true, () => {
      const row = db
        .prepare(
          `SELECT (SELECT application_id FROM pragma_application_id) id,
       (SELECT user_version FROM pragma_user_version) version,count(*) objects FROM sqlite_schema`,
        )
        .get()!
      if (row.id === 0x4f465050 && row.version === 1) return
      if (row.id !== 0 || row.version !== 0 || row.objects !== 0) throw Error('UNSUPPORTED_PAPER_SCHEMA')
      db.exec(readFileSync(join(process.cwd(), 'src/v5/paper/books.sql'), 'utf8'))
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function book(db: DatabaseSync, viewer: Viewer, id: string): Book {
  const row = db
    .prepare(
      `SELECT id,version,source,mode,status,revision,createdAt,updatedAt,start,end,rules,ledger
    FROM books WHERE id=? AND viewer=?`,
    )
    .get(id, viewer) as Row | undefined
  accept(row, 'BOOK_NOT_FOUND', 404)
  const value: Book = { ...row, rules: JSON.parse(row.rules), ledger: JSON.parse(row.ledger) }
  ensure(value.version === paperVersion)
  checkLedger(value.ledger, value.rules)
  return value
}

function history(db: DatabaseSync, id: string): Checkpoint[] {
  return db
    .prepare('SELECT point FROM checkpoints WHERE book=? ORDER BY revision')
    .all(id)
    .map((r) => JSON.parse(String(r.point)))
}

function lines(db: DatabaseSync, id: string, before?: number, all = false): BookLine[] {
  const rows = all
    ? db.prepare('SELECT seq,entry FROM journal WHERE book=? ORDER BY seq').all(id)
    : db
        .prepare('SELECT seq,entry FROM journal WHERE book=? AND seq<? ORDER BY seq DESC LIMIT ?')
        .all(id, before ?? Number.MAX_SAFE_INTEGER, bookLimits.page + 1)
  return rows.map((row) => ({ ...JSON.parse(String(row.entry)), seq: Number(row.seq) }))
}

function shelf(db: DatabaseSync, viewer: Viewer, at: number, id?: string, before?: number): Bookshelf {
  const books = db
    .prepare(
      `SELECT id,source,mode,status,revision,createdAt,updatedAt,
    json_extract(ledger,'$.cursor') cursor,json_extract(ledger,'$.signals') signals,
    json_extract(ledger,'$.fills') fills,json_extract(ledger,'$.equityMicro') equityMicro,
    json_extract(ledger,'$.returnBps') returnBps FROM books WHERE viewer=?
    ORDER BY createdAt DESC,id`,
    )
    .all(viewer)
    .map((r) => ({ ...r })) as BookCard[]
  let selected: BookView | null = null
  const focus = id ?? books[0]?.id
  if (focus) {
    const item = book(db, viewer, focus)
    const rows = lines(db, focus, before)
    const recent = rows.slice(0, bookLimits.page)
    selected = {
      ...item,
      history: history(db, focus),
      recent,
      before: rows.length > bookLimits.page ? recent.at(-1)!.seq : null,
    }
  }
  return { viewer, at, books, selected }
}

function create(cmd: Extract<BookCommand, { kind: 'paper.create' }>, at: number): Book {
  const { mode, source, capitalMicro, copyBps, marketCapBps, delaySeconds, slippageBps, feeBps } = cmd
  const rules = { capitalMicro, copyBps, marketCapBps, delaySeconds, slippageBps, feeBps }
  const end = mode === 'replay' ? at - paperLimits.lagSeconds : null
  const start = end === null ? at : end - paperLimits.sliceSeconds
  return {
    id: randomUUID(),
    version: paperVersion,
    mode,
    source,
    start,
    end,
    createdAt: at,
    updatedAt: at,
    status: 'active',
    revision: 0,
    rules,
    ledger: newLedger(rules, start),
  }
}

function room(db: DatabaseSync, viewer: Viewer) {
  const counts = db
    .prepare(
      "SELECT count(*) books,count(*) FILTER(WHERE status='active') active FROM books WHERE viewer=?",
    )
    .get(viewer)!
  accept(Number(counts.books) < bookLimits.books, 'BOOK_LIMIT')
  accept(Number(counts.active) < bookLimits.active, 'ACTIVE_LIMIT')
}

function verify(current: Book, cmd: Exclude<BookCommand, { kind: 'paper.create' }>) {
  accept(current.revision === cmd.revision, 'BOOK_CHANGED')
  if (cmd.kind === 'paper.remove') accept(current.status !== 'active', 'STOP_FIRST')
  else accept(current.status === 'active', 'BOOK_CLOSED')
}

async function compute(
  reader: PublicReads,
  cmd: BookCommand,
  item: Book,
  at: number,
): Promise<PaperStep | null> {
  const { ledger, rules } = item
  if (cmd.kind === 'paper.remove' || (cmd.kind === 'paper.create' && item.mode === 'forward')) return null
  if (cmd.kind === 'paper.stop') return freeze(ledger, rules, 'stopped')
  const target = Math.min(
    ledger.cursor + paperLimits.sliceSeconds,
    item.end ?? at - paperLimits.lagSeconds,
  )
  accept(target > ledger.cursor, 'NOT_READY')
  try {
    const frame = await readPaperFrame(reader, item.source, ledger, target)
    const step = advance(ledger, rules, frame, frame.through === item.end)
    if (
      (step.ledger.signals >= bookLimits.signals || item.revision + 1 >= bookLimits.steps) &&
      step.ledger.pending.length
    ) {
      const closed = freeze(step.ledger, rules, 'stopped')
      closed.entries.unshift(...step.entries)
      closed.point.marketGaps = step.point.marketGaps
      return closed
    }
    return step
  } catch (err) {
    if (err instanceof PaperReadError) throw new RegistryError(err.code, 503)
    throw new RegistryError('PAPER_CALCULATION', 503)
  }
}

function persist(
  db: DatabaseSync,
  viewer: Viewer,
  cmd: BookCommand,
  item: Book,
  step: PaperStep | null,
  at: number,
) {
  const { id, version, source, mode, status, createdAt, start, end, rules, ledger, revision } = item
  if (cmd.kind === 'paper.create') {
    room(db, viewer)
    db.prepare(
      `INSERT INTO books(id,viewer,version,source,mode,status,revision,createdAt,updatedAt,start,end,rules,ledger)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      viewer,
      version,
      source,
      mode,
      status,
      revision,
      createdAt,
      createdAt,
      start,
      end,
      JSON.stringify(rules),
      JSON.stringify(ledger),
    )
  } else {
    verify(book(db, viewer, id), cmd)
    if (cmd.kind === 'paper.remove') {
      db.prepare('DELETE FROM books WHERE id=? AND viewer=?').run(id, viewer)
      return null
    }
  }
  if (step) {
    const changed = step.ledger
    checkLedger(changed, rules)
    const nextStatus =
      cmd.kind === 'paper.stop'
        ? 'stopped'
        : changed.cursor === end
          ? 'complete'
          : changed.signals >= bookLimits.signals || revision + 1 >= bookLimits.steps
            ? 'limited'
            : 'active'
    const result = db
      .prepare(
        `UPDATE books SET status=?,ledger=?,revision=?,updatedAt=?
      WHERE viewer=? AND id=? AND revision=? AND status='active'`,
      )
      .run(
        nextStatus,
        JSON.stringify(changed),
        revision + 1,
        Math.max(at, item.updatedAt),
        viewer,
        id,
        revision,
      )
    accept(result.changes === 1, 'BOOK_CHANGED')
    let seq = ledger.fills + ledger.skipped
    const insert = db.prepare('INSERT INTO journal(book,seq,entry) VALUES(?,?,?)')
    for (const entry of step.entries) insert.run(id, ++seq, JSON.stringify(entry))
    ensure(seq === changed.fills + changed.skipped)
    db.prepare('INSERT INTO checkpoints(book,revision,point) VALUES(?,?,?)').run(
      id,
      revision + 1,
      JSON.stringify(step.point),
    )
  }
  return id
}

export function openBooks(config: Config = {}) {
  const db = connect(config.path ?? pathOf())
  const reader = config.reader ?? new PublicReads()
  const now = () => {
    const at = config.clock?.() ?? Math.floor(reader.now() / 1000)
    ensure(Number.isSafeInteger(at) && at > paperLimits.sliceSeconds + paperLimits.lagSeconds)
    return at
  }
  function read(viewer: Viewer, id?: string, before?: number) {
    accept(isViewer(viewer) && (id === undefined || validBookId(id)))
    accept(before === undefined || (id && Number.isSafeInteger(before) && before > 0))
    return transaction(db, false, () => shelf(db, viewer, now(), id, before))
  }
  function download(viewer: Viewer, id: string, revision: number): PaperArchive {
    accept(isViewer(viewer) && validBookId(id) && Number.isSafeInteger(revision) && revision >= 0)
    return transaction(db, false, () => {
      const value = book(db, viewer, id)
      accept(revision === value.revision, 'BOOK_CHANGED')
      const journal = lines(db, id, undefined, true)
      ensure(journal.length === value.ledger.fills + value.ledger.skipped)
      return {
        schema: 'oddsflock.paper.v1',
        simulated: true,
        asOf: now(),
        book: value,
        history: history(db, id),
        journal,
      }
    })
  }
  async function execute(viewer: Viewer, requestId: string, command: BookCommand) {
    accept(isViewer(viewer) && typeof requestId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(requestId))
    const cmd = parseBookCommand(command)
    const digest = createHash('sha256').update(JSON.stringify(cmd)).digest('hex')
    function replay() {
      const receipt = db
        .prepare('SELECT digest,book FROM receipts WHERE viewer=? AND requestId=?')
        .get(viewer, requestId)
      if (!receipt) return
      accept(receipt.digest === digest, 'IDEMPOTENCY_CONFLICT')
      return shelf(db, viewer, now(), receipt.book === null ? undefined : String(receipt.book))
    }
    // Read and check the revision before doing any public I/O. Network
    // calls never run under a transaction. Stop/delete can win this race.
    const attempt = transaction(db, false, () => {
      const repeat = replay()
      if (repeat) return { repeat }
      const at = now()
      if (cmd.kind === 'paper.create') {
        room(db, viewer)
        return { item: create(cmd, at), at }
      }
      const item = book(db, viewer, cmd.id)
      verify(item, cmd)
      return { item, at }
    })
    if (attempt.repeat) return attempt.repeat
    const step = await compute(reader, cmd, attempt.item, attempt.at)
    return transaction(db, true, () => {
      const repeat = replay()
      if (repeat) return repeat
      const at = now()
      const id = persist(db, viewer, cmd, attempt.item, step, at)
      db.prepare('INSERT INTO receipts(viewer,requestId,digest,book) VALUES(?,?,?,?)').run(
        viewer,
        requestId,
        digest,
        id,
      )
      return shelf(db, viewer, at, id ?? undefined)
    })
  }
  return { read, download, execute, close: () => db.close() }
}
export type PaperStore = ReturnType<typeof openBooks>
