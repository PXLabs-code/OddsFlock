import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const lockFile = 'operator.sqlite'
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const own = (s: Stats) => s.uid === process.getuid?.()
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
const createFile = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
class FileError extends Error {}
function check(ok: unknown, code = 'PRIVATE'): asserts ok {
  if (!ok) throw new FileError('MAC_' + code)
}
function local<T>(code: string, action: () => T): T {
  try {
    return action()
  } catch (e) {
    if (e instanceof FileError) throw e
    // Native errors include private paths and occasionally SQL or input text.
    throw new FileError('MAC_' + code)
  }
}
function regular(s: Stats | undefined): asserts s is Stats {
  check(s?.isFile() && own(s) && s.nlink === 1 && (s.mode & 0o7777) === 0o600)
}
function syncDir(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// Check every component before creating anything. macOS aliases such as
// /tmp must be resolved by the caller so archives and SQLite see one path.
function directory(path: string, create = false) {
  check(isAbsolute(path) && resolve(path) === path && path !== sep, 'DIR')
  check(path !== repo && !path.startsWith(repo + sep), 'REPOSITORY')
  let current = sep as string
  for (const component of path.slice(1).split(sep)) {
    const parent = current
    current = join(current, component)
    if (!stat(current)) {
      check(create, 'NO_DIRECTORY')
      mkdirSync(current, { mode: 0o700 })
      syncDir(parent)
    }
    const s = stat(current)
    check(s && s.isDirectory(), 'DIR')
    // A shared sticky temporary parent protects each user's own subdirectory.
    // The data directory itself must always be owned and private.
    const shared = (s.mode & 0o1002) === 0o1002
    check(own(s) || s.uid === 0 || shared, 'DIR')
    if (!shared) check(!stat(join(current, '.git')), 'REPOSITORY')
    if (current === path) check(own(s) && (s.mode & 0o7777) === 0o700)
  }
  check(realpathSync(path) === path, 'DIR')
  return path
}

export function folder(create = false): string {
  return local('DIR', () =>
    directory(
      process.env.ODDSFLOCK_MAC_DIR ??
        join(homedir(), 'Library', 'Application Support', 'OddsFlock', 'Follow-30d'),
      create,
    ),
  )
}

export function privatePath(dir: string, name: string): string {
  return local('FILE', () => {
    check(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name), 'NAME')
    const path = join(directory(dir), name)
    const s = stat(path)
    if (s) regular(s)
    return path
  })
}

export function read(dir: string, name: string): string {
  return local('READ', () => {
    // Closing an unrelated descriptor to the lock inode can release this
    // process's POSIX record locks, even if SQLite still owns a descriptor.
    check(name.toLowerCase() !== lockFile, 'LOCK_FILE')
    const path = privatePath(dir, name)
    const prior = stat(path)
    regular(prior)
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const file = fstatSync(fd)
      regular(file)
      check(same(file, prior))
      return readFileSync(fd, 'utf8')
    } finally {
      closeSync(fd)
    }
  })
}

// POSIX link publishes a completed first write without replacing a competing
// writer. Only an explicitly replaceable, unchanged inode may be renamed over.
function atomic(dir: string, name: string, replace: boolean, write: (fd: number, tmp: string) => void) {
  const path = privatePath(dir, name)
  const prior = stat(path)
  check(!prior || replace, 'EXISTS')
  const tmp = join(dir, '.staging-' + randomUUID())
  const fd = openSync(tmp, createFile, 0o600)
  const created = fstatSync(fd)
  try {
    try {
      regular(created)
      write(fd, tmp)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    const staged = stat(tmp)
    regular(staged)
    check(same(created, staged))
    if (prior) {
      const current = stat(path)
      regular(current)
      check(same(prior, current))
      renameSync(tmp, path)
    } else linkSync(tmp, path)
  } finally {
    const remaining = stat(tmp)
    if (remaining && same(remaining, created)) unlinkSync(tmp)
  }
  regular(stat(path))
  syncDir(dir)
}

export function save(dir: string, name: string, data: string, replace = false): void {
  local('WRITE', () => {
    check(name.toLowerCase() !== lockFile, 'LOCK_FILE')
    atomic(dir, name, replace, (fd) => writeFileSync(fd, data, 'utf8'))
  })
}

export function lock(dir: string): () => void {
  return local('LOCK', () => {
    const path = privatePath(dir, lockFile)
    for (const suffix of ['-wal', '-shm', '-journal']) privatePath(dir, lockFile + suffix)
    // Never unlink the lock file. All processes must lock the same inode.
    if (!stat(path)) {
      try {
        closeSync(openSync(path, createFile, 0o600))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    regular(stat(path))
    const db = new DatabaseSync(path, { timeout: 0 })
    try {
      db.exec('BEGIN EXCLUSIVE')
    } catch (error) {
      db.close()
      const code = (error as { errcode: number }).errcode & 255
      throw new FileError(code === 5 || code === 6 ? 'MAC_LOCKED' : 'MAC_LOCK')
    }
    return () =>
      local('UNLOCK', () => {
        if (db.isOpen) db.close()
      })
  })
}

function clean(db: DatabaseSync) {
  for (const table of ['paper_passwords', 'paper_sessions'])
    check(!db.prepare('SELECT 1 FROM main.' + table + ' LIMIT 1').get(), 'CREDENTIALS')
}

export function publish(dir: string, db: DatabaseSync): void {
  local('PUBLISH', () => {
    check(db.location() === null && !db.isTransaction, 'MEMORY')
    clean(db)
    for (const suffix of ['-wal', '-shm', '-journal'])
      check(!stat(privatePath(dir, 'cohort.sqlite' + suffix)), 'EXISTS')
    atomic(dir, 'cohort.sqlite', false, (_, tmp) => {
      // VACUUM excludes free pages that might still hold deleted passwords.
      db.prepare('VACUUM main INTO ?').run(tmp)
      const copy = new DatabaseSync(tmp, { readOnly: true })
      try {
        clean(copy)
        check(copy.prepare('PRAGMA quick_check').get()?.quick_check === 'ok', 'INTEGRITY')
        check(!copy.prepare('PRAGMA foreign_key_check').get(), 'INTEGRITY')
      } finally {
        copy.close()
      }
    })
  })
}

export function writeReport(dir: string, files: Record<string, string>): void {
  local('REPORT', () => {
    const reports = directory(join(directory(dir), 'reports'), true)
    const names = Object.keys(files)
    check(new Set(names.map((n) => n.toLowerCase())).size === names.length, 'NAME')
    for (const name of names) privatePath(reports, name)
    names.sort((a, b) => Number(a === 'index.html') - Number(b === 'index.html'))
    for (const name of names) save(reports, name, files[name], true)
  })
}
