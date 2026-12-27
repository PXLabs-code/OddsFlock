import { errorCode, type Report } from '../v31-keeper/control'
import { build, parseArgs, save, encode } from './build'

const emit: Report = (event, fields) => process.stderr.write(JSON.stringify({ event, ...fields }) + '\n')
async function main() {
  const args = parseArgs(process.argv.slice(2))
  const data = await build(args, emit)
  save(args, data)
  if (args.json) {
    process.stdout.write(encode(data))
    return
  }
  console.log(
    JSON.stringify({
      mode: args.write ? 'written' : args.verify ? 'matched' : 'preview',
      asOf: data.asOf,
      totals: data.totals,
      series: data.series.map((s) => ({ slug: s.slug, ...s.counts })),
      rolls: data.rolls.map((r) => r.slug),
    }),
  )
}
main().catch((e) => {
  emit('verification_failed', { code: errorCode(e) })
  process.exitCode = 1
})
