import assert from 'node:assert/strict'
import { v3Operations } from '../src/v3/protocol'
import { mkdir, writeFile } from 'node:fs/promises'
import { skill } from '../src/agents/discovery'
import { published } from '../src/agents/protocol'

async function generate() {
  const folder = new URL('../skills/oddsflock/', import.meta.url)
  await mkdir(folder, { recursive: true })
  const document = skill(published)
  for (const op of v3Operations)
    assert(document.includes(op.name) && document.includes(op.method + ' ' + op.path))
  assert(!document.includes('0x' + '0'.repeat(40)), 'Do not publish a placeholder address')
  await writeFile(new URL('SKILL.md', folder), document)
}
void generate()
