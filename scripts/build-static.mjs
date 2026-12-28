import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { releaseInputs } from './release-inputs.mjs'

const require = createRequire(import.meta.url)
// Build identical static assets for identical pinned sources, runtime and
// public configuration, including uncommitted changes in a release workspace.
const sum = createHash('sha256')
sum.update(
  JSON.stringify([
    process.version,
    process.env.NEXT_PUBLIC_BASE_PATH || '',
    process.env.WALLET_ORIGIN || '',
  ]),
)
for (const file of await releaseInputs(process.cwd())) {
  const hash = createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
  sum.update(JSON.stringify([file, hash]))
}
execFileSync(process.execPath, [require.resolve('next/dist/bin/next'), 'build', '--webpack'], {
  env: { ...process.env, PX_EXPORT: '1', ODDSFLOCK_BUILD_ID: sum.digest('hex').slice(0, 32) },
  stdio: 'inherit',
})
