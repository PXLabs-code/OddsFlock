import { useState } from 'react'
import {
  Check,
  ChevronDown,
  CircleCheck,
  Clock3,
  LockKeyhole,
  Rows3,
  SquareArrowOutUpRight,
} from 'lucide-react'
import { type Attestation, type FastReport, type FastRound, targetPrice } from '@/v32/model'
import { language } from '../agents/common'
import { Coin, px, usd } from '../v3/format'
import { Facts, ID, Stamp } from './parts'

function PriceProof({ en, row }: { en: boolean; row: Attestation }) {
  const t = language(en)
  return (
    <details className="lab-proof">
      <summary>
        {t('3 家交易所收盘价', '3 venue closes')}
        <ChevronDown size={15} />
      </summary>
      <div>
        <Facts
          items={[
            ['Coinbase Exchange', usd(row.pricesE8[0], 2)],
            ['Bitstamp', usd(row.pricesE8[1], 2)],
            ['Crypto.com Exchange', usd(row.pricesE8[2], 2)],
            [
              t('分钟线收盘时间', 'Candle close'),
              <span key="minute">
                <Stamp sec={row.observedAt} date /> UTC
              </span>,
            ],
            [
              t('行情抓取时间', 'Fetched'),
              <span key="fetch">
                <Stamp sec={row.fetchedAt} date /> UTC
              </span>,
            ],
          ]}
        />
        <dl className="lab-hashes">
          <dt>{t('签名摘要', 'Signed digest')}</dt>
          <ID en={en} text={row.digest} title={t('签名摘要', 'signed digest')} />
        </dl>
      </div>
    </details>
  )
}

function Markets({ en, row, fast }: { en: boolean; row: FastRound; fast: FastReport }) {
  const t = language(en)
  const [coin, setCoin] = useState<0 | 1>(0)
  const name = coin === 0 ? 'BTC' : 'ETH'
  const proof = row.settledAt ? row.proof?.[coin] : null
  const anchor = coin === 0 ? row.btcAnchorE8 : row.ethAnchorE8
  const traded = fast.receipts.some((r) => r.round === row.round && r.kind === 'buy')
  const sold = fast.receipts.some((r) => r.round === row.round && r.kind === 'sell')
  const direction = (yes: boolean) => (
    <span className={'lab-side ' + (yes ? 'lab-yes' : 'lab-no')}>{yes ? 'YES' : 'NO'}</span>
  )
  return (
    <div>
      <div className="lab-asset-header">
        <div className="lab-assets" role="group" aria-label={t('选择标的', 'Choose asset')}>
          {(['BTC', 'ETH'] as const).map((asset, i) => (
            <button
              key={asset}
              type="button"
              aria-pressed={coin === i}
              onClick={() => setCoin(i === 0 ? 0 : 1)}
            >
              <Coin asset={asset} size={20} />
              {asset}
            </button>
          ))}
        </div>
        <div className="lab-median">
          <span>{t('结算价', 'Settle price')}</span>
          <b>{proof ? usd(proof.priceE8, 2) : '—'}</b>
        </div>
      </div>
      {anchor && row.openedAt ? (
        <table className="lab-table">
          <caption className="sr-only">
            {name} · {t('本轮 5 个市场', '5 markets in this round')}
          </caption>
          <thead>
            <tr>
              <th scope="col">{t('目标价', 'Strike')} ≥</th>
              <th scope="col">Agent</th>
              <th scope="col">{t('结果', 'Result')}</th>
              <th scope="col">{t('兑付', 'Payout')}</th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: 5 }, (_, i) => {
              const index = coin * 5 + i
              const side = !!(row.agentYesMask & (1 << index))
              const yes = row.resultYesMask == null ? null : !!(row.resultYesMask & (1 << index))
              const paid = !!(row.claimedAt && traded && sold) && yes !== null
              return (
                <tr key={index}>
                  <th scope="row">{usd(targetPrice(anchor, index), 2)}</th>
                  <td>{traded ? direction(side) : '—'}</td>
                  <td>{yes == null ? '—' : direction(yes)}</td>
                  <td>
                    {!paid ? (
                      '—'
                    ) : yes === side ? (
                      <span className="lab-hit">
                        <Check size={13} /> 1.00
                      </span>
                    ) : (
                      '0.00'
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : (
        <div className="lab-empty">{t('等待本轮市场创建回执', 'Awaiting market creation receipt')}</div>
      )}
      <div className="lab-outcomes">
        <div>
          <span>
            {t('每个市场', 'Per market')} · {t('买入 ', 'Bought ')}
            {traded ? 2 : '—'} {t('份，卖出 ', ' · sold ')}
            {sold ? 1 : '—'}
            {t(' 份', '')}
          </span>
          <strong>
            {t('本轮总兑付', 'Round payout')} {row.payoutMicro != null ? px(row.payoutMicro, 2) : '—'}
          </strong>
        </div>
        <p>
          {t(
            '每份固定 0.50 个测试单位。每个标的设 5 个目标价，结算价达到目标价即为 YES。',
            'Fixed price of 0.50 test units per share. Each asset has five strikes. YES wins at or above the strike.',
          )}
        </p>
        {proof && <PriceProof en={en} row={proof} />}
      </div>
    </div>
  )
}

export function Rounds({ en, fast }: { en: boolean; fast: FastReport }) {
  const t = language(en)
  const [chosen, choose] = useState<number | null>(null)
  const [local, zone] = useState(false)
  const { rounds } = fast
  const latest = rounds.filter((r) => r.openedAt).at(-1) ?? rounds[0]
  const row = chosen == null ? latest : rounds[chosen]
  const label = (r: FastRound) =>
    r.settledAt ? t('已结算', 'Settled') : r.openedAt ? t('已创建', 'Created') : t('待创建', 'Planned')
  const steps: [string, number | null][] = [
    [t('交易截止', 'Cutoff'), row.closesAt],
    [t('最早核价', 'First check'), row.eligibleAt],
    [t('结算入块', 'Settled'), row.settledAt],
    [t('领取入块', 'Claimed'), row.claimedAt],
  ]
  return (
    <section className="vx-card lab-rounds">
      <div className="lab-section-title">
        <h2>
          <Rows3 size={17} />
          {t('轮次明细', 'Round details')}
        </h2>
        <div className="lab-switch" role="group" aria-label={t('时区', 'Time zone')}>
          <button type="button" aria-pressed={!local} onClick={() => zone(false)}>
            UTC
          </button>
          <button type="button" aria-pressed={local} onClick={() => zone(true)}>
            {t('本地', 'Local')}
          </button>
        </div>
      </div>
      <div className="lab-round-select" role="group" aria-label={t('选择轮次', 'Select round')}>
        {rounds.map((r, i) => {
          const Icon = r.settledAt ? CircleCheck : r.openedAt ? Clock3 : LockKeyhole
          return (
            <button
              type="button"
              key={r.round}
              aria-pressed={row.round === r.round}
              onClick={() => choose(i)}
            >
              <span>
                {t('第 ', 'Round ')}
                {r.round}
                {t(' 轮', '')}
              </span>
              <span>
                <Icon size={14} />
                {label(r)}
              </span>
            </button>
          )
        })}
      </div>
      <div className="lab-times">
        <p>
          <span>
            {t('开市', 'Opened')} <Stamp sec={row.openedAt} local={local} date />
            {local ? t(' 本地时间', ' local') : ' UTC'}
          </span>
          <span>{t('截止后 90 秒可核价', 'Check 90s after cutoff')}</span>
        </p>
        <dl>
          {steps.map(([label, sec]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <Stamp sec={sec} local={local} relativeTo={row.openedAt ?? row.closesAt} />
              </dd>
            </div>
          ))}
        </dl>
      </div>
      <Markets en={en} row={row} fast={fast} />
      <div className="lab-round-foot">
        <a href="#receipts" className="vx-textlink">
          {t('查看链上回执', 'View receipts')}
          <SquareArrowOutUpRight size={13} />
        </a>
        <span>{t('每轮 10 个市场合并为一笔结算', 'One settlement transaction per 10 markets')}</span>
      </div>
    </section>
  )
}
