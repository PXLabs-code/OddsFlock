// These checks apply only to the public, anonymously readable OddsFlock build.
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'

export const origin = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site'
export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
export type Baseline = {
  worker: string
  home: string
  staticFiles: Record<string, string>
  inline: string[]
}

export const walletCode =
  /eth_requestAccounts|wallet_requestPermissions|wallet_switchEthereumChain|wallet_addEthereumChain|personal_sign|eth_sign|eth_sendTransaction|\/api\/wallet\//i

export function assetPath(path: string) {
  return /^\/_next\/static\/(?:chunks\/(?:[\w-]+\/)*[\w.-]+\.js|css\/[\w-]+\.css)$/.test(path)
}

// Inspect static Next output only. Redacted diagnostics for a modified gateway
// response never contain URLs or code from the received document.
export function scripts(html: string) {
  // Bound work on malformed pages with many unterminated script tags.
  if ((html.match(/<script\b/gi) ?? []).length > 128) throw Error('SCRIPT_LIMIT')
  const external: string[] = []
  const inline: string[] = []
  for (const [, attr, content] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const src = attr.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)
    if (src) external.push(src[1] ?? src[2] ?? src[3])
    else if (content) {
      const hash = createHash('sha256').update(content.replaceAll('\r\n', '\n')).digest('base64')
      inline.push("'sha256-" + hash + "'")
    }
  }
  return { external, inline }
}

// The offline Worker test checks the receipt origin of a local build. The
// public CLI and its requests always use the constant production origin.
export function profile(bytes: Buffer, expected: string, site = origin): Baseline {
  if (!/^[a-f0-9]{64}$/.test(expected) || sha256(bytes) !== expected) throw Error('WORKER_DIGEST')
  // Only the JSON banner emitted by build-worker.mjs is parsed, never evaluated.
  const prefix = 'const ASSETS='
  const code = bytes.toString('utf8')
  const first = code.slice(0, code.indexOf('\n')).trimEnd()
  const pins = code.match(/WALLET_ORIGIN:"https:\/\/[^"]+"/g)
  if (
    !first.startsWith(prefix) ||
    !first.endsWith(';') ||
    pins?.length !== 1 ||
    pins[0] !== 'WALLET_ORIGIN:' + JSON.stringify(site)
  )
    throw Error('WORKER_FORMAT')
  const assets = JSON.parse(first.slice(prefix.length, -1))
  const html: string = assets['/index.html'].data
  if (typeof html !== 'string' || Buffer.byteLength(html) > 512_000) throw Error('PAGE_FORMAT')
  const { external, inline } = scripts(html)
  const styles = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/gi)].map(
    (m) => m[1],
  )
  if (
    !external.length ||
    !inline.length ||
    !styles.length ||
    walletCode.test(html) ||
    !external.every((p) => p.endsWith('.js')) ||
    !styles.every((p) => p.endsWith('.css'))
  )
    throw Error('PAGE_FORMAT')
  const staticFiles: Record<string, string> = {}
  for (const path of [...external, ...styles]) {
    if (!assetPath(path) || typeof assets[path]?.data !== 'string' || walletCode.test(assets[path].data))
      throw Error('ASSET_FORMAT')
    staticFiles[path] = sha256(assets[path].data)
  }
  return { worker: expected, home: sha256(html), staticFiles, inline }
}

export async function localWorkerBytes() {
  const file = new URL('../../dist/server/index.js', import.meta.url)
  for (const dir of [new URL('../', file), new URL('./', file)]) {
    if (!(await lstat(dir)).isDirectory()) throw Error('WORKER_DIRECTORY')
  }
  const info = await lstat(file)
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error('WORKER_FILE')
  return readFile(file)
}

export async function localProfile(expected: string) {
  return profile(await localWorkerBytes(), expected)
}
