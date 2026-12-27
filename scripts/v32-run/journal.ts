import assert from 'node:assert/strict'
import { constants, promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastReport } from '../../src/v32/model'
import type { State } from './safety'

export const dir = '.px-lab'
export const stateFile = join(dir, 'run.json')
export const releaseFile = 'docs/evidence/v32-fast.json'

export async function readJson<T>(file: string): Promise<T> {
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const s = await h.stat()
    assert(s.isFile() && s.size > 0 && s.size < 384 * 1024)
    return JSON.parse(await h.readFile('utf8'))
  } finally {
    await h.close()
  }
}
export async function atomic(file: string, value: unknown) {
  const data = JSON.stringify(value, null, 2) + '\n'
  assert(
    data.length < 384 * 1024 &&
      !/private.?key|mnemonic|bearer|credential|session|serializedTransaction|rawTx|\bhttps?:|\/workspace\/|\.sqlite/i.test(
        data,
      ),
  )
  const folder = dirname(file)
  const tmp = join(folder, '.' + basename(file) + '.' + randomUUID())
  const h = await fs.open(tmp, 'wx', 0o600)
  try {
    await h.writeFile(data)
    await h.sync()
  } finally {
    await h.close()
  }
  await fs.rename(tmp, file)
  const d = await fs.open(folder, 'r')
  try {
    await d.sync()
  } finally {
    await d.close()
  }
}
export async function reserve() {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await fs.lstat(dir)
  assert(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0)
  const check = await fs.readdir(dir)
  assert(check.length === 0, 'Separate the previous journal before a new test')
  await fs.writeFile(join(dir, 'active'), new Date().toISOString(), { flag: 'wx', mode: 0o600 })
}
export const saveState = (s: State) => atomic(stateFile, s)
export const readState = () => readJson<State>(stateFile)
export const archived = () => readJson<FastReport>(releaseFile)
