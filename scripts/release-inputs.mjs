// Both packaging steps bind the Worker to the same set of local inputs.
// The build receipt contains file digests, never source files or environment data.
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'

export async function releaseInputs(root) {
  const inputs = [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'next.config.ts',
    'postcss.config.mjs',
    'scripts/build-worker.mjs',
    'scripts/build-sdk.mjs',
    'scripts/package-site.mjs',
    'scripts/release-inputs.mjs',
    ...['btc-vibenet', 'btc-recheck', 'v3-summary', 'agent-atlas', 'agent-delta', 'agent-nova'].map(
      (name) => 'docs/evidence/' + name + '.json',
    ),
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
  for (const dir of ['src', 'worker', 'packages/agent-client']) await walk(dir)
  return inputs.sort()
}
