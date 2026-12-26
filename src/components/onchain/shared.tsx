'use client'
import { createContext, useContext } from 'react'
import { ExternalLink, Copy } from 'lucide-react'
import type { Address } from 'viem'
import { useX } from '../exchange'
import { copy } from '../wallet'
import type { Request, Market, Snapshot, Pending } from '@/web3/chain'
import { networks, type NetworkId } from '@/web3/networks'
import { short, type Session } from '@/web3/client'
export type Translate = (zh: string, en: string) => string
export type Desk = {
  net: NetworkId
  address?: Address
  session?: Session
  readyToSign: boolean
  snapshot?: Snapshot
  stale: boolean
  busy: boolean
  now: bigint
  connect: () => void
  review: (request: Request) => void
  setContract: (contract?: Address) => void
  refresh: () => void
  history: Pending[]
  recheck: (item: Pending) => void
  checking: string
  pick: (market: bigint, yes?: boolean, sell?: boolean, shares?: string) => void
  selectContract: () => void
}
export const DeskContext = createContext<Desk | null>(null)
export function useDesk() {
  const value = useContext(DeskContext)
  if (!value) throw Error('Missing Web3 desk')
  return value
}
export const px = (n: bigint) =>
  (n / 100n).toLocaleString('en-US') + '.' + String(n % 100n).padStart(2, '0')
export const pct = (bps: bigint) =>
  (Number(bps) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%'
export const count = (n: bigint) => n.toLocaleString('en-US')
export function question(m: Market, t: Translate) {
  return m.kind === 1n
    ? t('24 小时内，成交额会达到 1,000 PX 吗？', m.question)
    : m.kind === 2n
      ? t('3 天内，至少会有 5 个地址买入吗？', m.question)
      : m.kind === 3n
        ? t('7 天后，YES 总持仓会达到 500 份吗？', m.question)
        : m.question
}
export function rule(m: Market, t: Translate) {
  return m.kind === 1n
    ? t('截止时，买入成本与卖出回款合计达到 1,000 PX 即为 YES。重复交易计入成交额。', m.rules)
    : m.kind === 2n
      ? t('截止前，至少 5 个不同地址买入任意方向即为 YES。卖出不会减少已统计的地址数。', m.rules)
      : m.kind === 3n
        ? t('截止时，所有交易者合计持有至少 500 份 YES 即为 YES。卖出会减少计数。', m.rules)
        : m.rules
}
export function topic(kind: bigint, t: Translate) {
  return kind === 1n
    ? t('成交额', 'Volume')
    : kind === 2n
      ? t('参与地址', 'Buyers')
      : kind === 3n
        ? t('YES 持仓', 'YES shares')
        : t('自定义', 'Custom')
}
export function actionName(type: Request['type'], t: Translate) {
  return (
    (
      {
        deploy: t('部署新合约', 'Deploy contract'),
        faucet: t('领取 10,000 PX', 'Claim 10,000 PX'),
        createMarket: t('创建市场', 'Create market'),
        openRound: t('开启新一轮', 'Open a round'),
        claim: t('领取结算', 'Claim payout'),
        resolve: t('公布结果', 'Resolve market'),
        settleRound: t('触发结算', 'Settle round'),
        voidMarket: t('超时作废', 'Void market'),
        setPaused: t('调整交易状态', 'Update trading'),
        buy: t('买入', 'Buy'),
        sell: t('卖出', 'Sell'),
      } as Record<Request['type'], string>
    )[type] || t('交易', 'Transaction')
  )
}
export function amountDue(m: Market) {
  const p = m.position
  if (!p || p.claimed || !m.result) return 0n
  return m.result === 3n ? (p.yes + p.no) * 50n : (m.result === 1n ? p.yes : p.no) * 100n
}

export function Explorer({
  value,
  tx = false,
  full = false,
}: {
  value: string
  tx?: boolean
  full?: boolean
}) {
  const { net } = useDesk()
  return <ChainLink net={net} value={value} tx={tx} full={full} />
}
export function ChainLink({
  net,
  value,
  tx = false,
  full = false,
}: {
  net: NetworkId
  value: string
  tx?: boolean
  full?: boolean
}) {
  const { t } = useX()
  const explorer = networks[net].explorer
  return (
    <span className="chain-address" title={value}>
      {explorer ? (
        <a
          target="_blank"
          rel="noopener noreferrer"
          href={
            (net === 42431 ? 'https://tempo.com/explorer' : explorer) +
            (tx ? '/tx/' : '/address/') +
            value +
            (net === 42431 ? '/?chain=testnet' : '')
          }
        >
          {full ? value : short(value)} <ExternalLink size={13} />
        </a>
      ) : (
        <span>{full ? value : short(value)}</span>
      )}
      <button
        type="button"
        aria-label={tx ? t('复制交易哈希', 'Copy transaction hash') : t('复制地址', 'Copy address')}
        onClick={() => copy(value, t)}
      >
        <Copy size={14} />
      </button>
    </span>
  )
}
export function State({ market: m }: { market: Market }) {
  const { now } = useDesk(),
    { t } = useX()
  const pending = m.closesAt <= now
  return (
    <span className={'chain-state ' + (m.result ? 'done' : pending || m.paused ? 'halt' : '')}>
      {m.result
        ? m.result === 3n
          ? t('已作废', 'Void')
          : t('结果 ', 'Result ') + (m.result === 1n ? 'YES' : 'NO')
        : pending
          ? t('待结算', 'Closed')
          : m.paused
            ? t('已暂停', 'Paused')
            : t('交易中', 'Open')}
    </span>
  )
}
export function Details({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <div className="ticket-math">
      {rows.map(([key, value]) => (
        <div key={key}>
          <span>{key}</span>
          <b>{value}</b>
        </div>
      ))}
    </div>
  )
}
export function SignIn({ children }: { children?: React.ReactNode }) {
  const { connect, session } = useDesk(),
    { t } = useX()
  return (
    <button className="wallet-trigger sign-button" onClick={connect}>
      {children ?? (session ? t('重新连接钱包', 'Reconnect wallet') : t('钱包登录', 'Connect wallet'))}
    </button>
  )
}
