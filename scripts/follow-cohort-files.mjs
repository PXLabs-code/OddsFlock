// Private local storage for the finite cohort client. Never include a path,
// file contents or an OS error message in a diagnostic.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'

const { O_RDWR, O_WRONLY, O_RDONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
const privateFile = (s) => s.isFile() && s.nlink === 1 && s.uid === process.getuid() && !(s.mode & 0o077)
const stat = (path) => fs.lstatSync(path, { throwIfNoEntry: false })

export class CohortFileError extends Error {
  constructor(stage, cause) {
    const detail = ['ENOSPC', 'EDQUOT', 'EIO', 'EROFS', 'EACCES', 'EEXIST'].includes(cause?.code)
      ? '_' + cause.code
      : ''
    super('RUN_LOCAL_' + stage + detail)
    this.code = this.message
  }
}

function local(stage, fn) {
  try {
    return fn()
  } catch (error) {
    if (error instanceof CohortFileError) throw error
    throw new CohortFileError(stage, error)
  }
}

export function cohortFiles(root) {
  const log = join(root, 'client.ndjson')
  local('DIRECTORY', () => {
    const s = fs.lstatSync(root)
    if (
      fs.realpathSync(root) !== root ||
      !s.isDirectory() ||
      s.uid !== process.getuid() ||
      s.mode & 0o077
    )
      throw new CohortFileError('PRIVATE_DIR')
    // A killed process cannot run finally. Report the orphan without reading
    // or removing anything, including files left by older client versions.
    if (fs.readdirSync(root).some((n) => /^(?:cohort|slot-\d{3})\.json\.[0-9a-f]{16}$/.test(n)))
      throw new CohortFileError('TEMP_REMAINS')
    const existing = stat(log)
    if (existing && !privateFile(existing)) throw new CohortFileError('PRIVATE_LOG')
  })

  function statePath(name) {
    if (!/^(?:cohort|slot-\d{3})\.json$/.test(name)) throw new CohortFileError('PRIVATE_FILE')
    return join(root, name)
  }

  function read(name) {
    return local('READ', () => {
      const path = statePath(name)
      const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
      try {
        if (!privateFile(fs.fstatSync(fd))) throw new CohortFileError('PRIVATE_FILE')
        return JSON.parse(fs.readFileSync(fd, 'utf8'))
      } finally {
        fs.closeSync(fd)
      }
    })
  }

  function save(name, value, replace = false) {
    local('WRITE', () => {
      const path = statePath(name)
      const prior = stat(path)
      if (!replace && prior) throw new CohortFileError('WRITE_EEXIST')
      if (replace && (!prior || !privateFile(prior))) throw new CohortFileError('PRIVATE_FILE')
      const tmp = path + '.' + randomBytes(8).toString('hex')
      // An exclusive-open failure must never enter our cleanup path.
      const fd = fs.openSync(tmp, 'wx', 0o600)
      let owned,
        moved = false
      try {
        try {
          owned = fs.fstatSync(fd)
          fs.writeFileSync(fd, JSON.stringify(value) + '\n')
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        if (!same(owned, stat(tmp))) throw new CohortFileError('TEMP_CHANGED')
        if (replace) {
          const current = stat(path)
          if (!same(prior, current) || !privateFile(current)) throw new CohortFileError('STATE_CHANGED')
          fs.renameSync(tmp, path)
          moved = true
        } else {
          // Publish a complete first write without clobbering an existing slot.
          fs.linkSync(tmp, path)
        }
      } finally {
        if (!moved)
          local('CLEANUP', () => {
            const current = stat(tmp)
            if (!current) return
            if (!same(owned, current)) throw new CohortFileError('TEMP_CHANGED')
            try {
              fs.unlinkSync(tmp)
            } catch (error) {
              // If the directory refuses removal, strip the secret from our
              // unlinked-to-state scratch inode. A successful first link has
              // two names and must keep the published file intact.
              if (current.nlink === 1) {
                const scratch = fs.openSync(tmp, O_WRONLY | O_NOFOLLOW | O_NONBLOCK)
                try {
                  const retained = fs.fstatSync(scratch)
                  if (same(owned, retained) && retained.nlink === 1) fs.ftruncateSync(scratch, 0)
                } finally {
                  fs.closeSync(scratch)
                }
              }
              throw error
            }
          })
      }
    })
  }

  function append(record) {
    local('LOG_WRITE', () => {
      const line = Buffer.from(JSON.stringify(record) + '\n')
      const prior = stat(log)
      if (prior && !privateFile(prior)) throw new CohortFileError('PRIVATE_LOG')
      const fd = fs.openSync(log, O_RDWR | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600)
      try {
        const before = fs.fstatSync(fd)
        if (!privateFile(before) || (prior && !same(prior, before)))
          throw new CohortFileError('PRIVATE_LOG')
        const tail = Buffer.alloc(1)
        if (before.size && (fs.readSync(fd, tail, 0, 1, before.size - 1) !== 1 || tail[0] !== 10))
          throw new CohortFileError('LOG_PARTIAL')
        let written = 0
        try {
          written = fs.writeSync(fd, line)
          if (written !== line.length) throw new CohortFileError('LOG_SHORT_WRITE')
          fs.fsyncSync(fd)
        } catch (error) {
          // Roll back only the suffix this append wrote. Never truncate past
          // a concurrent append or delete the existing log on error.
          if (written && fs.fstatSync(fd).size === before.size + written)
            fs.ftruncateSync(fd, before.size)
          throw error
        }
      } finally {
        fs.closeSync(fd)
      }
    })
  }
  return { read, save, append }
}
