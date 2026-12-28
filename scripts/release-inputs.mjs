// Both packaging steps bind the Worker to the same set of local inputs.
// The build receipt contains file digests, never source files or environment data.
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// Pin the order and exact bytes of migrations already applied on main.
export const applied = [
  ['0000_wallet', '58d6ecbea62ff78d94d40e5cd99cd0ae2d9b217aa210535c074cb2a5dfa878ad'],
  ['0001_observations', '11f45e3711fb0749507f10562304c31bc9786dd80a21a93504a4188004dc3bc4'],
  ['0002_agent_forecasts', '5f66211fec9b88aa8f0e7a76e9e9384c8b983b7f2af850a261786d3a0602d1a0'],
  ['0003_discovery_cache', '953c3d2cb6cbabaa7e2817e60a1b7e912cd1d3532e07ea44e4c888a979100c34'],
  ['0004_paper_accounts', 'f66e6defcc24da1aa1a23e999f897fd93f6f472bea4d7515c459cbe9d79643a9'],
  ['0005_email_login', '01a1079e4b76781baa3b435af6e60e014c58e667a59ffdaf67257bd840c2f4e3'],
]

export async function releaseInputs(root) {
  const inputs = [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'next.config.ts',
    'postcss.config.mjs',
    'scripts/build-worker.mjs',
    'scripts/build-static.mjs',
    'scripts/vps.mjs',
    'public/mark.svg',
    'scripts/package-site.mjs',
    'scripts/release-inputs.mjs',
  ]
  const walk = async (relative) => {
    const directory = join(root, relative)
    assert((await lstat(directory)).isDirectory(), 'Expected source directory: ' + relative)
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = relative + '/' + item.name
      if (item.isDirectory()) await walk(path)
      else {
        assert(item.isFile(), 'Expected a regular source file: ' + path)
        if (/\.(css|m?[jt]sx?)$/.test(item.name)) inputs.push(path)
      }
    }
  }
  for (const dir of ['src', 'worker']) await walk(dir)
  return inputs.sort()
}
