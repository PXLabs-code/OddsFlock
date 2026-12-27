import { Control, errorCode, type Report } from '../v31-keeper/control'
import { Journal, statePath } from '../v31-keeper/journal'
import { appendPins, load, rollState } from './files'
import { argumentsFor, official, type Certificate } from './plan'
import { execute, inspect } from './run'
import { verifyCertificate } from './verify'

const emit: Report = (event, details) => {
  const out = event === 'alert' ? process.stderr : process.stdout
  out.write(JSON.stringify({ at: new Date().toISOString(), event, ...details }) + '\n')
}
async function main() {
  const {
    rounds,
    execute: send,
    deadline,
    append,
    verify,
    reconcile,
  } = argumentsFor(process.argv.slice(2))
  if (verify) {
    const report = load<Certificate>(verify)
    if (append) emit('roll_registry_updated', { added: await appendPins(report) })
    else {
      const verified = await verifyCertificate(official, report)
      emit('roll_verified', {
        round: verified.round,
        transactions: verified.records.map((r) => r.receipt.hash),
        pins: verified.records.map((r) => r.pin),
      })
    }
    return
  }
  if (!send && !reconcile) return inspect(official, rounds, emit)
  const controller = new AbortController()
  const stop = () => controller.abort()
  const journal = new Journal(rollState())
  const ctl = new Control(journal, deadline, controller.signal, emit)
  try {
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    emit('roll_started', {
      rounds,
      append,
      reconcile,
      deadlineUtc: new Date(deadline * 1000).toISOString(),
    })
    await execute(official, rounds, statePath(), ctl, append, reconcile)
  } finally {
    journal.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
main().catch((error) => {
  const code = errorCode(error)
  emit('alert', { code, notice: 'Check reserved hashes and the factory before any manual recovery.' })
  process.exitCode = code === 'OPERATOR_STOP' ? 130 : 1
})
