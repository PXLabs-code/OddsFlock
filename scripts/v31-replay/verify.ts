import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { isHash } from 'viem'
import { archiveName, boardName, detailsName, readArchive, sha256, fail } from './archive'
import { audit } from './audit'

async function main() {
  const args = process.argv.slice(2)
  const candidate = args[0] === '--candidate'
  const record = candidate && args[2] === '--record'
  const lookup = !candidate && args.length === 2 && args[0] === '--hash' && isHash(args[1])
  assert(
    args.length === 0 || lookup || (candidate && (args.length === 2 || (args.length === 3 && record))),
    'Use --hash 0x... or --candidate PATH [--record]',
  )
  const root = 'docs/evidence'
  const path = candidate ? args[1] : join(root, archiveName)
  assert.equal(basename(path), archiveName)
  const { bytes, data } = readArchive(path)
  const digest = sha256(bytes)
  if (!candidate)
    assert.equal(JSON.parse(readFileSync(join(root, boardName), 'utf8')).summary.sha256, digest)
  if (record) assert.equal(data.header.mode, 'full', 'Only the complete release workload can be recorded')
  const start = performance.now()
  const { board, details } = await audit(data, digest)
  const elapsedMs = Math.round(performance.now() - start)
  if (candidate) {
    const output = record ? root : dirname(path)
    const save = (name: string, body: Buffer | string) => {
      const file = join(output, name)
      const tmp = file + '.' + process.pid + '.tmp'
      writeFileSync(tmp, body, { flag: 'wx' })
      renameSync(tmp, file)
    }
    if (record) save(archiveName, bytes)
    save(detailsName, JSON.stringify(details) + '\n')
    save(boardName, JSON.stringify(board, null, 2) + '\n')
    console.log('Verified candidate at', output)
  } else {
    assert.deepEqual(board, JSON.parse(readFileSync(join(root, boardName), 'utf8')))
    assert.deepEqual(details, JSON.parse(readFileSync(join(root, detailsName), 'utf8')))
  }
  console.log({ ...board.summary, replayMs: elapsedMs })
  if (lookup) {
    const row = data.rows.find((r) => r.hash === args[1].toLowerCase())
    assert(row, 'Unknown isolated transaction')
    const {
      hash,
      action,
      from,
      block,
      blockHash,
      logsHash,
      gasUsed,
      gasPriceWei,
      index,
      poolBps,
      yesBps,
      amount,
    } = row
    console.log({
      hash,
      action,
      from,
      block,
      blockHash,
      logsHash,
      gasUsed,
      gasPriceWei,
      index,
      poolBps,
      yesBps,
      amount,
    })
  }
}
main().catch(fail)
