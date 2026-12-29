// No custom origins, headers or account endpoints. Only --preview can
// read one page of public trades for the fixed historical window.
import { sites42 } from './public-acceptance/sites42'
import { recover } from './public-acceptance/recovery'
import { statusCode } from './public-acceptance/http'

const args = process.argv.slice(2)
const mode = !args.length
  ? 'check'
  : args[0] === '--refresh'
    ? 'refresh'
    : args[0] === '--archive'
      ? 'archive'
      : args[0] === '--preview'
        ? 'preview'
        : null
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || args.length > 1 || !mode) {
  console.log(JSON.stringify({ outcome: 'FAIL', reason: 'INVALID_ARGUMENTS_OR_TLS', calls: [] }))
  process.exitCode = 1
} else {
  try {
    const result = await recover(sites42, (req) => fetch(req), mode)
    console.log(JSON.stringify(result))
    process.exitCode = statusCode(result)
  } catch {
    console.log(JSON.stringify({ mode, outcome: 'FAIL', reason: 'LOCAL_ERROR' }))
    process.exitCode = 1
  }
}
