// Forked only by verification-performance.mjs for process-cold measurements.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createApp } from '../../scripts/vps.mjs'
assert.ok(process.send && /^of-bench-[a-zA-Z0-9]{6}$/.test(process.argv[2]))
const filename = join(tmpdir(), process.argv[2], 'isolated.sqlite')
const { origin } = JSON.parse(readFileSync('dist/release.json', 'utf8'))
const { server } = await createApp({ origin, filename })
server.listen(0, '127.0.0.1', () => process.send(server.address().port))
process.on('disconnect', () => {
  server.close()
  server.closeAllConnections()
})
