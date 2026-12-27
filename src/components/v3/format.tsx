import { formatUnits } from 'viem'
import { ServiceError } from '@/agents/protocol'
import type { V3Intent, V3Market } from '@/v3/types'
import { language, navigate } from '../agents/common'

const names: Record<string, string> = {
  BTC: 'Bitcoin',
  ETH: 'Ethereum',
  SOL: 'Solana',
  XRP: 'XRP',
  LINK: 'Chainlink',
  ADA: 'Cardano',
  DOGE: 'Dogecoin',
  LTC: 'Litecoin',
}
export const assetName = (s: string) => names[s] || s

export const verifyUrl = (hash: string, en: boolean, slug = 'v3') =>
  navigate(en) + 'verify/?hash=' + hash + (slug === 'v3' ? '' : '&series=' + slug)
export const marketUrl = (id: number, en: boolean, slug = 'v3') =>
  navigate(en) + '?market=' + id + (slug === 'v3' ? '' : '&series=' + slug)
export const gas = (s: string) => formatUnits(BigInt(s), 18)
const group = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
function exact(value: string, places: number, minimum = 0) {
  const [whole, part = ''] = formatUnits(BigInt(value), places).split('.')
  return group(whole) + (part || minimum ? '.' + part.padEnd(minimum, '0') : '')
}
export const usd = (v: string, minimum = 0) => '$' + exact(v, 8, minimum)
export const px = (s: string | bigint, minimum = 0) => exact(String(s), 6, minimum)
export const odds = (bps: number) => Number((bps / 100).toFixed(2)) + '%'
export const cents = (bps: number) => Number((bps / 100).toFixed(2)) + '¢'
export const utc = (time: number, day = false) =>
  new Date(time * 1000)
    .toISOString()
    .slice(day ? 0 : 5, 16)
    .replace('T', ' ')
export function state(m: V3Market, en: boolean) {
  const t = language(en)
  return m.result === 'VOID'
    ? t('已作废', 'Void')
    : m.result || (m.status === 'open' ? t('交易中', 'Open') : t('待结算', 'Closed'))
}
export function actionName(key: V3Intent['action'], en: boolean) {
  const t = language(en)
  return {
    buy: t('买入', 'Buy'),
    sell: t('卖出', 'Sell'),
    faucet: t('领取测试币', 'Faucet'),
    settle: t('提交结算', 'Settle'),
    claim: t('领取结算款', 'Claim'),
    voidMarket: t('超时作废', 'Void market'),
  }[key]
}
export function problem(e: unknown, en: boolean) {
  const t = language(en)
  const code = e instanceof ServiceError ? e.code : e instanceof Error ? e.message : ''
  switch (code) {
    case 'RPC_UNAVAILABLE':
      return t(
        '暂时无法读取测试链，已暂停交易。',
        'Testnet reads are temporarily unavailable. Trading paused.',
      )
    case 'PRICE_LOCKED':
    case 'EVIDENCE_CHANGED':
    case 'NOT_CLOSED':
      return t(
        '价格凭证或结算状态已更新，请刷新并重新核对。',
        'The price evidence or settlement state changed. Refresh and review again.',
      )
    case 'GAS_CHANGED':
      return t('Gas 估算发生变化，请重新核对。', 'Gas estimate changed. Review again.')
    case 'GAS_REQUIRED':
      return t('需要 Base Vibenet 测试 ETH 支付 Gas。', 'Get Base Vibenet test ETH for gas.')
    case 'UNSUPPORTED_ACCOUNT':
      return t('本版仅支持独立的测试 EOA 钱包。', 'Use a dedicated, non-delegated test EOA.')
    case 'STALE_QUOTE':
    case 'STALE_BLOCK':
    case 'QUOTE_CHANGED':
    case 'NONCE_CHANGED':
    case 'ORDER_CHANGED':
      return t(
        '报价、区块或交易序号已变化，请刷新并重新核对。',
        'Quote, block or nonce changed. Refresh and review.',
      )
    case 'REJECTED':
      return t('你已在钱包中取消。', 'Request declined in your wallet.')
    case 'PENDING':
      return t(
        '有一笔钱包请求尚未核实。请到持仓页对照钱包记录，避免重复提交。',
        'Check pending activity in Portfolio before submitting again.',
      )
    case 'STORAGE':
    case 'LOCK_UNAVAILABLE':
      return t(
        '需要站点存储权限和支持 Web Locks 的安全浏览器。',
        'Allow site storage and use a secure browser with Web Locks.',
      )
    case 'RECEIPT_PENDING':
      return t('尚无足够区块确认，请稍后核验。', 'Waiting for block confirmations. Check again shortly.')
    case 'RECEIPT_MISMATCH':
    case 'UNVERIFIED_MARKET':
    case 'UNVERIFIED_RESPONSE':
    case 'UNVERIFIED_DEPLOYMENT':
    case 'SIMULATION_MISMATCH':
      return t(
        '合约、指令或回执核对失败，已停止操作。请在钱包中复核。',
        'Contract, order or receipt mismatch. Stopped. Check your wallet.',
      )
    case 'INSUFFICIENT_BALANCE':
    case 'INSUFFICIENT_FUNDS':
      return t('测试 pxUSDC 余额不足。', 'Insufficient test pxUSDC.')
    case 'INSUFFICIENT_SHARES':
    case 'INSUFFICIENT_POSITION':
      return t('可卖份额不足。', 'Not enough shares.')
    case 'WRONG_CHAIN':
    case 'WRONG_NETWORK':
    case 'SESSION_CHANGED':
    case 'expired':
    case 'account':
    case 'chain':
      return t(
        '请切换至 Base Vibenet 并重新用钱包登录。',
        'Switch to Base Vibenet and reconnect your wallet.',
      )
    case 'MARKET_CLOSED':
      return t('市场已截止，请刷新查看结算条件。', 'Trading closed. Refresh for settlement.')
    case 'INVALID_ARGUMENT':
      return t('请核对地址、市场和数量。', 'Check the address, market and size.')
    default:
      return t('暂时无法核实测试网数据，请稍后刷新。', 'Could not verify testnet data. Refresh shortly.')
  }
}
export const favoritesFor = (address: string) => 'px:v3:favorites:' + address
const marks: Record<string, { bg: string; body: React.ReactNode }> = {
  BTC: {
    bg: '#f7931a',
    body: (
      <g transform="rotate(14 20 20)" fill="none" stroke="white" strokeWidth="2.1">
        <path d="M13 11h9a5 4.4 0 0 1 0 8.8h-6m0 0h7a5.6 4.7 0 0 1 0 9.4H13M16 10v19" strokeWidth="3.3" />
        <path d="M18 6.6v5m4-5v5M18 29v4.3m4-4.3v4.3" />
      </g>
    ),
  },
  ETH: {
    bg: '#627eea',
    body: (
      <>
        <path d="M20 4 10.6 20.2 20 25.7l9.4-5.5Z" fill="#fff" />
        <path d="M20 4v21.7l9.4-5.5Z" fill="#b8c6ff" />
        <path d="M10.6 22.2 20 35.5l9.4-13.3L20 27.7Z" fill="white" />
        <path d="M20 35.5V27.7l9.4-5.5Z" fill="#b8c6ff" />
      </>
    ),
  },
  SOL: {
    bg: '#15151f',
    body: (
      <>
        <path d="M9 14h18l4-4H13Z" fill="#50f1bf" />
        <path d="M9 18h18l4 4H13Z" fill="#68bcff" />
        <path d="M9 30h18l4-4H13Z" fill="#aa82fc" />
      </>
    ),
  },
  XRP: {
    bg: '#1b2331',
    body: (
      <path
        d="m9 11 7 7q4 4 8 0l7-7m-22 18 7-7q4-4 8 0l7 7"
        fill="none"
        stroke="white"
        strokeWidth="2.8"
      />
    ),
  },
  LINK: {
    bg: '#2255f7',
    body: <path d="m20 8 10.4 6v12L20 32 9.6 26V14Z" fill="none" stroke="white" strokeWidth="4.2" />,
  },
  ADA: {
    bg: '#1552b8',
    body: (
      <g fill="white">
        {Array.from({ length: 6 }, (_, i) => (
          <g key={i} transform={'rotate(' + i * 60 + ' 20 20)'}>
            <circle cx="20" cy="14.5" r="2" />
            <circle cx="20" cy="7.2" r="1" />
            <circle cx="25" cy="11.1" r="1.5" />
          </g>
        ))}
      </g>
    ),
  },
  DOGE: {
    bg: '#b69b45',
    body: <path d="M14 10v20h6c12 0 12-20 0-20Zm-5 10h13" fill="none" stroke="white" strokeWidth="3.2" />,
  },
  LTC: {
    bg: '#406ec8',
    body: <path d="M18 8h5l-3 11 6-2-.8 3-6 2-1.2 5h11l-1.3 4h-16l2-7-4 1.4 1-3 4-1.4Z" fill="white" />,
  },
}
export function Coin({ asset, size = 34 }: { asset: string; size?: number }) {
  const icon = marks[asset]
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="20" fill={icon?.bg || 'var(--blue)'} />
      {icon?.body}
    </svg>
  )
}
