import { mkdir, writeFile } from 'node:fs/promises'
import { skill } from '../src/agents/discovery'
import { published } from '../src/agents/protocol'

async function generate() {
  const folder = new URL('../skills/predictx/', import.meta.url)
  await mkdir(folder, { recursive: true })
  await writeFile(new URL('SKILL.md', folder), skill(published))
}
void generate()
