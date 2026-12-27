import { readFileSync, statSync } from 'node:fs'
import { maxArchiveBytes, reviewFile } from '../src/v5/paper/verify'

// Only read an explicitly selected local file. Never echo its contents,
// address, path, or individual balances to a log.
function main() {
  const [file, ...rest] = process.argv.slice(2)
  try {
    if (!file || rest.length) throw Error()
    const details = statSync(file)
    if (!details.isFile() || details.size > maxArchiveBytes) throw Error()
    const result = reviewFile(readFileSync(file))
    console.log(JSON.stringify({ scope: 'paper-accounting-only', ...result }))
    if (!result.ok) process.exitCode = 1
  } catch {
    console.error('Expected one local OddsFlock paper JSON export (up to 96 MiB).')
    process.exitCode = 2
  }
}
main()
