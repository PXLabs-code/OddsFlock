import { Control, errorCode, type Report } from './control'
import { Journal, statePath, review } from './journal'
import { check, parseKeeperArgs } from './policy'
import { verifyReport } from './report'
import { maintain, readOnly } from './run'

const emit: Report = (event, fields) => {
  const stream = event === 'alert' ? process.stderr : process.stdout
  stream.write(JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n')
}
async function main(args: string[]) {
  if (args[0] === '--verify-report') {
    check(args.length === 2 && args[1] && !args[1].startsWith('-'), 'INVALID_ARGUMENT')
    const report = await verifyReport(args[1])
    emit('report_verified', report)
    check(report.observedOnly === 0, 'PARTIAL_RECEIPT_COVERAGE')
    return
  }
  const options = parseKeeperArgs(args)
  if (options.review) {
    for (const row of review(statePath(), options.targets)) emit('history', row)
    return
  }
  if (!options.execute && !options.reconcile) return readOnly(options.targets, emit)
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const journal = new Journal(statePath())
  const ctl = new Control(journal, options.deadline, controller.signal, emit)
  try {
    emit('started', {
      mode: options.reconcile ? 'reconcile' : options.once ? 'once' : 'until',
      scopes: options.targets.map((t) => ({ series: t.slug, contract: t.net.address, ids: t.ids })),
      deadlineUtc: new Date(options.deadline * 1000).toISOString(),
      allowVoid: options.allowVoid,
    })
    await maintain(options, ctl)
  } catch (error) {
    const pending = journal.pending()
    if (pending) emit('alert', { code: 'PENDING_DO_NOT_RESEND', job: pending.job, hash: pending.hash })
    throw error
  } finally {
    journal.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
main(process.argv.slice(2)).catch((error) => {
  const code = errorCode(error)
  emit('alert', { code })
  process.exitCode = code === 'OPERATOR_STOP' ? 130 : 1
})
