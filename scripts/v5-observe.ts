// Finite foreground experiment; Ctrl+C stops the reads. The only inputs
// are an integer round count or the ID of an existing local study.
import { existsSync, mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { gzipSync, gunzipSync } from 'node:zlib'
import { PublicReads } from '../src/v4/polymarket/source'
import { beginStudy, createStudy, type Study, type Wave } from '../src/v5/paper/study'

const root = join(process.cwd(), '.px-lab', 'v5-studies')
function save(path: string, value: unknown) {
  const temp = path + '.' + process.pid + '.writing'
  writeFileSync(temp, gzipSync(JSON.stringify(value)), { mode: 0o600, flag: 'wx', flush: true })
  try {
    linkSync(temp, path)
  } finally {
    unlinkSync(temp)
  }
}
function read<T>(path: string): T {
  return JSON.parse(
    gunzipSync(readFileSync(path), { maxOutputLength: 128 * 1024 * 1024 }).toString('utf8'),
  )
}

async function main() {
  const [arg = '1', id, ...rest] = process.argv.slice(2)
  const existing = arg === 'resume' || arg === 'report'
  if (
    rest.length ||
    (existing
      ? !/^\d{13}$/.test(id ?? '')
      : id !== undefined || !(/^[1-9]\d{0,2}$/.test(arg) && Number(arg) <= 168))
  )
    throw Error('Expected 1–168 hourly rounds, or report/resume followed by a local study ID')
  const reader = new PublicReads()
  const key = existing ? id : String(Date.now())
  const dir = join(root, key)
  const path = join(dir, 'study.json.gz')
  let setup: Study
  if (existing) setup = read<Study>(path)
  else {
    setup = await beginStudy(reader, Number(arg))
    mkdirSync(root, { recursive: true, mode: 0o700 })
    mkdirSync(dir, { mode: 0o700 })
    save(path, setup)
    console.log('Study', key, 'started', new Date(setup.started * 1000).toISOString())
  }
  const study = createStudy(setup)
  for (let i = 1; i <= setup.rounds; i++) {
    const file = join(dir, i + '.json.gz')
    if (existsSync(file)) {
      study.include(read<Wave>(file))
      continue
    }
    if (arg === 'report') break
    const at = study.eligibleAt() * 1000
    if (at > Date.now()) {
      console.log('Next public sample', i, new Date(at).toISOString())
      await wait(at - Date.now() + 50)
    }
    const wave = await study.observe(reader)
    study.include(wave)
    save(file, wave)
    console.log(JSON.stringify(study.report()))
  }
  if (arg === 'report') console.log(JSON.stringify(study.report(), null, 2))
}
void main()
