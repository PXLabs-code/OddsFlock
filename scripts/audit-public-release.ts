// One anonymous GET pass. Nothing from the command line can select a URL.
import { localProfile } from './public-acceptance/baseline'
import { sites42 } from './public-acceptance/sites42'
import { audit, statusCode } from './public-acceptance/http'

async function main() {
  const args = process.argv.slice(2)
  if (
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
    (args.length &&
      (args.length !== 2 || args[0] !== '--worker-sha256' || !/^[a-f0-9]{64}$/.test(args[1])))
  ) {
    console.log(JSON.stringify({ outcome: 'FAIL', reason: 'INVALID_ARGUMENTS_OR_TLS', calls: [] }))
    return 1
  }
  const baseline = args.length ? await localProfile(args[1]).catch(() => null) : sites42
  if (!baseline) {
    console.log(JSON.stringify({ outcome: 'FAIL', reason: 'UNVERIFIED_LOCAL_WORKER', calls: [] }))
    return 1
  }
  const report = await audit(baseline, (request) => fetch(request))
  console.log(JSON.stringify(report))
  return statusCode(report)
}
process.exitCode = await main()
