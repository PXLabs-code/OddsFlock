import { readFile, stat } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { PublicReads } from '../src/v4/polymarket/source'
import { comparisonInput, compareWindow } from '../src/v4/polymarket/comparison'

async function main() {
  const id = process.argv[2]
  if (!/^\d{13}$/.test(id)) throw Error('Expected the 13-digit local audit ID')
  const path = '.px-lab/v4-audits/' + id + '.json'
  const file = await stat(path)
  if (!file.isFile() || file.size > 1024 * 1024) throw Error('Expected an audit file under 1 MiB')
  const samples = comparisonInput(JSON.parse(await readFile(path, 'utf8')), Math.floor(Date.now() / 1000))
  const reports = []
  const reader = new PublicReads()
  for (const { period, cold } of samples) {
    if (reports.length) await pause(10_100)
    const report = await compareWindow(reader, period, cold)
    reports.push(report)
    if (report.failed || report.count === 0) process.exitCode = 1
  }
  console.log(JSON.stringify({ id, reports }, null, 2))
}
void main()
