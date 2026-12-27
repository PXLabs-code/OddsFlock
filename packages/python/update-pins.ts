// Maintainer tool only. No HTTP discovery or RPC: the reviewed release and
// generated ABIs are the sole source of network, selector and market pins.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { getAbiItem, toFunctionSelector } from 'viem'
import { published, version } from '../../src/agents/protocol'
import { identity, publicV3 } from '../../src/v3/config'
import { abi } from '../../src/v3/contract'
import { reporterDelay, oracleSources } from '../../src/v3/oracle'
import { seriesBook, seriesDirectory } from '../../src/v31/series/registry'

const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 1 && args[0] === '--check'))
const file = 'packages/python/oddsflock.py'
const initial = readFileSync(file, 'utf8')
const dir = seriesDirectory()
const selectors = Object.fromEntries(
  (['buy', 'sell'] as const).map((name) => [name, toFunctionSelector(getAbiItem({ abi, name }))]),
)
const base = {
  origin: published,
  version,
  identity: identity(publicV3),
  rpc: publicV3.rpc,
  reporterDelay,
  sources: oracleSources,
  selectors,
}
const json = (value: unknown) => JSON.stringify(value).replaceAll("'", '\\u0027')
const terms = seriesBook.map(
  ({ slug, catalogue }) =>
    json(slug) + ':[' + catalogue.map((m) => json([m.asset, m.targetE8, m.closesAt])).join(',\n') + ']',
)
const content = [
  '# BEGIN PINNED RELEASE',
  "_RELEASE = json.loads(r'''" + json(base) + "''')",
  "_DIRECTORY = json.loads(r'''[\n" + dir.map(json).join(',\n') + "\n]''')",
  "_TERMS = json.loads(r'''{\n" + terms.join(',\n') + "\n}''')",
  '# END PINNED RELEASE',
].join('\n')
const marker = /# BEGIN PINNED RELEASE\n[\s\S]*?# END PINNED RELEASE/g
assert.equal(initial.match(marker)?.length, 1)
const updated = initial.replace(marker, () => content)
if (args[0] === '--check')
  assert(
    initial === updated,
    'Python release pins are stale. Review the registry and rerun update-pins.ts.',
  )
else if (initial !== updated) writeFileSync(file, updated)
console.log(
  'OddsFlock Python release registry',
  dir.length,
  'series,',
  dir.reduce((n, d) => n + d.count, 0),
  'markets',
)
