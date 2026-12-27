import { published } from '../../agents/protocol'

export const pilotPath = '/pilot.md'
export const walletPilot = '0xC977CEfeE019D52f67f64E8875b40EDa71deD058'
export const pilotCommand = 'python3 -I -B oddsflock.py check BTC'
export const walletExample = [
  "import { createDelegateClient } from './delegate.mjs'",
  "const sdk = createDelegateClient('btc-hour-a')",
  "const state = await sdk.read('" + walletPilot + "')",
  'const { block, active, balanceMicro, openCostMicro, lossMicro } = state',
  'console.log({ block, active, balanceMicro, openCostMicro, lossMicro })',
].join('\n')
export const receiptExample = [
  "import { inspectSettlement } from './v3.mjs'",
  "const url = '" + published + "/evidence/v31.json'",
  'const res = await fetch(url, {',
  "  redirect: 'error', credentials: 'omit', cache: 'no-store',",
  '  signal: AbortSignal.timeout(25000),',
  '})',
  "if (!res.ok) throw Error('Archive unavailable')",
  'const snapshot = await res.json()',
  "const slug = 'btc-hour-a'",
  'const batch = snapshot.series.find(s => s.slug === slug)',
  'const entry = batch?.markets.find(m => m.marketId === 3)',
  "if (entry?.status !== 'confirmed') {",
  "  console.log('No confirmed entry in this release')",
  '} else {',
  '  const { receipt, source } = await inspectSettlement(snapshot, slug, 3)',
  '  console.log({ receipt: receipt.hash, result: receipt.result, lock: source.hash })',
  '}',
].join('\n')

// A fixed public domain makes copied trials independent of preview or local hosts.
export function pilotGuide(origin = published) {
  const sdk = (file: string) =>
    '- [' +
    file +
    '](' +
    published +
    '/sdk/' +
    file +
    ') · [SHA-256](' +
    published +
    '/sdk/' +
    file +
    '.sha256)'
  return [
    '# OddsFlock 3.1 · Agent connection test',
    '',
    'Read-only test on Base Vibenet, chain 84538453. No account, signing, funds, API key or repository access required. This network may reset. Test pxUSDC has no monetary value.',
    '',
    '中文提示　请单独核对文件摘要、部署清单及源码。三个示例均为只读，依次检查首次报价、已撤销授权的钱包和已归档结算。请勿提交私钥、钱包、真实资产或团队身份。首次报价检查只向本机标准输出写入结果，是否分享由你决定。',
    '',
    'See [the illustrated instructions](' +
      origin +
      '/en/docs/#wallet-sdk). The following commands target the public test deployment even when you view this guide on a local preview.',
    '',
    '## Files',
    '',
    'Use a new empty folder. Download only the file you need and its checksum. Inspect the file and compare its digest with an independently trusted release before executing it. A checksum from this same server detects version drift or transfer errors only. Stop on any mismatch. No package installation is needed.',
    '',
    sdk('oddsflock.py'),
    sdk('delegate.mjs'),
    sdk('v3.mjs'),
    '',
    '## 1. Fetch a verified one-share quote',
    '',
    'Use Python 3.10+ and the reviewed oddsflock.py file. Run once from its directory.',
    '',
    '```sh',
    pilotCommand,
    '```',
    '',
    'The CLI uses four anonymous GETs. It checks the registry and market terms, selects one strike for the next suitable BTC expiry, and verifies a one-share YES quote locally. It cannot place an order. You may replace BTC with ETH, SOL, XRP, LINK, ADA, DOGE or LTC. Do not pass a wallet address, key or URL.',
    '',
    'The only report is one line of JSON on your machine. Exit 0 means quoted in under 300,000 ms. Exit 1 means no valid quote. Exit 2 means a valid quote at or beyond the time limit. firstQuoteMs starts inside the script before discovery. It excludes manual setup and file download. No report is uploaded. A local report does not establish identity, adoption, block inclusion, real volume or uptime.',
    '',
    'If you decide to share a result with the person who invited you, review just this JSON first. Keep local paths, logs, strategy details, identity, keys and wallet activity private. Report unsuccessful trials as well. No contact information is collected by this command.',
    '',
    '## 2. Read the public delegation rehearsal',
    '',
    'Save as wallet.mjs next to the reviewed delegate.mjs and use Node.js 22+ to run node wallet.mjs. Read the fixed test wallet on the pinned RPC. An inactive policy does not close positions. Use the live state to check balances. A site logout does not revoke a contract permission.',
    '',
    '```js',
    walletExample,
    '```',
    '',
    'To check one of your own authorized operations, keep the original intent, reviewed plan and wallet-returned hash independently. Use sdk.receipt(intent, plan, hash) with the original series and check status and confirmations. A hash alone cannot prove what you approved. Do not submit these materials to this site.',
    '',
    '## 3. Verify a released settlement on chain',
    '',
    'Save as settlement.mjs next to the reviewed v3.mjs and run node settlement.mjs. The sample uses market 3 of btc-hour-a. A threshold can share its source price and still have the opposite YES or NO outcome. The SDK rechecks both the selected receipt and the first lock via the pinned RPC, including inclusion, confirmation depth, contract code, events, price and report signature. This verifies the selected records only. It depends on that RPC and a single test reporter.',
    '',
    '```js',
    receiptExample,
    '```',
    '',
    'If a claim is missing, the network is unavailable or any check fails, do not infer a result. The [release archive](' +
      published +
      '/evidence/v31.json) updates with releases. [Live status](' +
      published +
      '/en/status/?series=btc-hour-a) is separate. For MCP see the [agent guide](' +
      published +
      '/SKILL.md).',
    '',
  ].join('\n')
}
