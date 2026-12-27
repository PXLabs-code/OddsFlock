import { ChevronDown, FileClock } from 'lucide-react'
import { useState } from 'react'
import type { Action, FastReport, FastReceipt } from '@/v32/model'
import { language } from '../agents/common'
import { gas } from '../v3/format'
import { Facts, ID, Stamp } from './parts'

const actions: Record<Action, [string, string]> = {
  oracle: ['部署预言机', 'Deploy oracle'],
  deploy: ['创建市场', 'Deploy markets'],
  faucet: ['领取测试单位', 'Test funding'],
  grant: ['授权', 'Grant'],
  buy: ['买入', 'Buy'],
  sell: ['卖出', 'Sell'],
  settle: ['结算', 'Settle'],
  claim: ['领取', 'Claim'],
  roll: ['续期', 'Rollover'],
  revoke: ['撤销授权', 'Revoke'],
}

function RecordRow({ tx, en }: { tx: FastReceipt; en: boolean }) {
  const t = language(en)
  const label = actions[tx.kind][+en]
  const hashes: [string, string][] = [
    [t('交易哈希', 'Transaction hash'), tx.hash],
    [t('签名地址', 'Sender'), tx.from],
    [tx.to ? t('调用合约', 'Contract') : t('新建合约', 'Created contract'), tx.to ?? tx.created!],
    [t('区块哈希', 'Block hash'), tx.blockHash],
  ]
  return (
    <details className="lab-receipt">
      <summary className="lab-record-row">
        <span>{tx.round ? '#' + tx.round : '—'}</span>
        <b>{label}</b>
        <span>
          <Stamp sec={tx.time} />
        </span>
        <code>
          {tx.hash.slice(0, 8)}…{tx.hash.slice(-5)}
        </code>
        <ChevronDown size={15} />
      </summary>
      <div>
        <Facts
          items={[
            [
              t('入块时间', 'Included'),
              <span key="time">
                <Stamp sec={tx.time} date /> UTC
              </span>,
            ],
            [t('区块高度', 'Block'), '#' + tx.block],
            ['Nonce', tx.nonce],
            [t('Gas 用量', 'Gas used'), tx.gasUsed],
            [
              t('测试 ETH 手续费', 'Gas in test ETH'),
              gas(String(BigInt(tx.gasUsed) * BigInt(tx.gasPrice))),
            ],
          ]}
        />
        <dl className="lab-hashes">
          {hashes.map(([label, id]) => (
            <div key={label}>
              <dt>{label}</dt>
              <ID title={label} text={id} en={en} />
            </div>
          ))}
        </dl>
      </div>
    </details>
  )
}

export function Receipts({ en, fast }: { en: boolean; fast: FastReport }) {
  const t = language(en)
  const [filter, setFilter] = useState('all')
  const [limit, show] = useState(6)
  const rows = fast.receipts
    .filter(
      (r) =>
        filter === 'all' ||
        (filter === 'trade'
          ? ['buy', 'sell']
          : filter === 'close'
            ? ['settle', 'claim', 'roll']
            : ['grant', 'revoke']
        ).includes(r.kind),
    )
    .reverse()
  const options = [
    ['all', t('全部', 'All')],
    ['trade', t('买卖', 'Trades')],
    ['close', t('结算与续期', 'Settlement & rolls')],
    ['grant', t('授权', 'Grants')],
  ]
  return (
    <section id="receipts" className="vx-card lab-records" tabIndex={-1}>
      <div className="lab-section-title">
        <h2>
          <FileClock size={17} />
          {t('链上回执', 'Transaction receipts')}
          <span>{fast.receipts.length}</span>
        </h2>
        <div className="lab-switch" role="group" aria-label={t('回执类型', 'Receipt type')}>
          {options.map(([value, text]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => {
                setFilter(value)
                show(6)
              }}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
      <div className="lab-record-row lab-columns">
        <span>{t('轮次', 'No.')}</span>
        <span>{t('操作', 'Action')}</span>
        <span>{t('时间', 'Time')} · UTC</span>
        <span>{t('交易哈希', 'Tx hash')}</span>
      </div>
      {rows.slice(0, limit).map((tx) => (
        <RecordRow key={tx.hash} tx={tx} en={en} />
      ))}
      {!rows.length && <p className="lab-empty">{t('暂无对应回执', 'No matching receipts')}</p>}
      {limit < rows.length && (
        <button type="button" className="lab-more" onClick={() => show(limit + 6)}>
          {t('查看更多', 'Show more')} · {rows.length - limit}
        </button>
      )}
    </section>
  )
}
