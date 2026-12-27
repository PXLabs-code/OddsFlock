import { mkdir, writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { auditPeriod } from '../src/v4/polymarket/audit'
import { limits } from '../src/v4/polymarket/source'

async function main() {
  const dir = '.px-lab/v4-audits'
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const rounds = Number(process.argv[2] ?? 1)
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 168)
    throw Error('Expected 1 to 168 hourly rounds')
  for (let i = 0; i < rounds; i++) {
    const started = Date.now()
    const reports = []
    for (const period of ['day', 'week', 'month', 'all'] as const) {
      // Separate cold caches. Avoid overlapping their ten-second quota windows.
      if (reports.length) await pause(10_100)
      const report = await auditPeriod(period)
      reports.push(report)
      const { rows, ...summary } = report.cold
      console.log(
        period,
        summary,
        'warm hits',
        report.warm.hits,
        'checked',
        rows.filter((r) => r.check).length,
      )
      if (report.cold.listingFailed || report.warm.listingFailed) process.exitCode = 1
    }
    const file = dir + '/' + started + '.json'
    await writeFile(
      file,
      JSON.stringify(
        { version: '4.2', source: 'Polymarket Data API v2', limits, started, reports },
        null,
        2,
      ) + '\n',
      { flag: 'wx', mode: 0o600 },
    )
    console.log(file)
    if (i + 1 < rounds) await pause(Math.max(0, started + 3600000 - Date.now()))
  }
}
void main()
