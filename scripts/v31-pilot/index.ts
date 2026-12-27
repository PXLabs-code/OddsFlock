import { parseResults, recheckQuote, summarize } from './check'

async function main() {
  const verify = process.argv.length === 3 && process.argv[2] === '--rpc'
  if (process.argv.length !== 2 && !verify) throw Error()
  if (process.stdin.isTTY) throw Error()
  const parts: Buffer[] = []
  let bytes = 0
  for await (const part of process.stdin) {
    bytes += part.length
    if (bytes > 410000) throw Error()
    parts.push(part)
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts))
  const rows = parseResults(text)
  let checked = 0
  if (verify)
    for (const row of rows) {
      if (!row.market) continue
      try {
        await recheckQuote(row.market)
      } catch {
        console.error(
          'Unverified historical quote. Check the block, amount, release and RPC availability.',
        )
        process.exitCode = 2
        return
      }
      checked++
    }
  console.log(JSON.stringify({ ...summarize(rows), historicalQuotesChecked: checked }))
}

main().catch(() => {
  console.error(
    'Expected 1-100 unique, unmodified JSON lines from the reviewed Python client on stdin. Optional flag --rpc.',
  )
  process.exitCode = 1
})
