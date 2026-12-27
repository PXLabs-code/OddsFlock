// Foreground, finite read-only study. No wallet or registry connection.
import { setTimeout as wait } from 'node:timers/promises'
import { collectRound } from '../src/v4/evidence/cohort'
import { openEvidence } from '../src/v4/evidence/store'
import { PublicReads } from '../src/v4/polymarket/source'

async function main() {
  const arg = process.argv[2] ?? '1'
  if (
    process.argv.length > 3 ||
    !(arg === 'report' || (/^[1-9]\d{0,2}$/.test(arg) && Number(arg) <= 168))
  )
    throw Error('Expected 1 to 168 hourly rounds or report')
  const store = openEvidence()
  try {
    if (arg === 'report') {
      console.log(JSON.stringify(store.report(), null, 2))
      return
    }
    const reader = new PublicReads()
    for (let i = 0; i < Number(arg); i++) {
      const previous = store.latest()
      if (previous) {
        const next = (previous.started + 3600) * 1000
        if (next > Date.now()) {
          console.log('Next eligible observation', new Date(next).toISOString())
          await wait(next - Date.now() + 50)
        }
      }
      const round = await collectRound(store, reader)
      console.log(JSON.stringify(store.report().rounds.at(-1)))
      if (round.returned === null) process.exitCode = 1
    }
  } finally {
    store.close()
  }
}
void main()
