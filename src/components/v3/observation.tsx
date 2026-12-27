'use client'
import { useEffect, useState } from 'react'
import { ExternalLink, ShieldCheck, RefreshCw, CircleAlert } from 'lucide-react'
import { keccak256 } from 'viem'
import { type V3Network, requireV3 } from '@/v3/config'
import { apiV3 } from '@/v3/checkout'
import { ServiceError } from '@/agents/protocol'
import type { catalogue } from '@/v3/catalogue'
import { useSeries } from './series'
import { isOracleAsset, oracleSources, sourceUrls, verifyProof, type Observation } from '@/v3/oracle'
import recheck from '../../../docs/evidence/btc-recheck.json'
import type { V3Receipt, V3Recheck } from '@/v3/types'
import { language } from '../agents/common'
import { usd, utc } from './format'

async function recoverPrices(r: V3Receipt, event: (typeof catalogue)[number], net: V3Network) {
  requireV3(isOracleAsset(event.asset) && r.sourceMarketId && r.proofHash)
  // The first settlement embeds all prices. Shared-price transactions have
  // empty calldata for the proof. Only use an archive matching the chain hash.
  const proof = r.proof ?? (await apiV3(net).oracle({ marketId: r.sourceMarketId })).proof
  requireV3(proof && proof !== '0x' && keccak256(proof) === r.proofHash)
  const o = await verifyProof(net, event.asset, event.closesAt, proof)
  requireV3(
    o.priceE8 === r.priceE8 &&
      o.observedAt === r.observedAt &&
      (BigInt(o.priceE8) >= BigInt(event.targetE8) ? 'YES' : 'NO') === r.result,
  )
  return o
}
export function SignedPrices({ r, en }: { r: V3Receipt; en: boolean }) {
  const t = language(en)
  const { catalogue, net, apiPath } = useSeries()
  const event = r.marketId ? catalogue[r.marketId - 1] : undefined
  const [observed, show] = useState<Observation | null>()
  useEffect(() => {
    if (!event || r.status !== 'confirmed' || r.action !== 'settle') return
    let active = true
    recoverPrices(r, event, net).then(
      (o) => {
        if (active) show(o)
      },
      () => {
        if (active) show(null)
      },
    )
    return () => {
      active = false
    }
  }, [r, event, net])
  if (!event || r.action !== 'settle' || r.status !== 'confirmed' || !r.sourceMarketId) return null
  const link = apiPath + 'oracle/?marketId=' + r.sourceMarketId
  if (!observed)
    return (
      <a className="vx-textlink" href={link} target="_blank" rel="noreferrer">
        {observed === null
          ? t('未取得完整签名，检查链上价格来源', 'Full proof unavailable. Check source market')
          : t('核验三源签名中…', 'Verifying signed prices…')}{' '}
        <ExternalLink size={13} />
      </a>
    )
  const urls = sourceUrls(observed.asset, observed.closesAt)
  return (
    <section className="vx-observation">
      <div className="vx-between">
        <h3>
          <ShieldCheck size={16} />
          {t('价格签名已核验', 'Price signature verified')}
        </h3>
        <a href={link} target="_blank" rel="noreferrer" className="vx-textlink">
          JSON <ExternalLink size={12} />
        </a>
      </div>
      <p>
        {observed.asset}/USD · {utc(observed.observedAt, true)} UTC
      </p>
      {r.marketId && r.proofHash && (
        <Revision key={r.hash} id={r.marketId} digest={r.proofHash} en={en} />
      )}
      {oracleSources.map((name, i) => (
        <a key={name} className="vx-feed-price" href={urls[i]} target="_blank" rel="noreferrer">
          <span>
            {name} <ExternalLink size={11} />
          </span>
          <b>{usd(observed.pricesE8[i], 2)}</b>
        </a>
      ))}
      <p>
        {t(
          '一个测试签发者记录三家收盘价。点来源可查看对应分钟线。',
          'One test reporter signed the three closes. Open a venue to compare its candle.',
        )}
      </p>
    </section>
  )
}

export function Revision({ id, digest, en }: { id: number; digest: string; en: boolean }) {
  const { net, apiPath } = useSeries()
  const t = language(en)
  const archived = recheck.proofHash === digest && recheck.marketIds.includes(id)
  const [latest, save] = useState<V3Recheck>()
  const [phase, setPhase] = useState<'idle' | 'checking' | 'cooldown' | 'retry' | 'failed'>('idle')
  const busy = phase === 'checking' || phase === 'cooldown' || phase === 'retry'
  // Only this read-only comparison can retry. Unmounting the receipt cancels
  // the timer and discards late responses, including when switching markets.
  useEffect(() => {
    if (phase === 'cooldown') {
      const timer = window.setTimeout(() => setPhase('retry'), 10_000)
      return () => window.clearTimeout(timer)
    }
    if (phase !== 'checking' && phase !== 'retry') return
    let active = true
    async function compare() {
      try {
        const r = await apiV3(net).recheck({ marketId: id })
        requireV3(r.proofHash === digest)
        if (active) {
          save(r)
          setPhase('idle')
        }
      } catch (error) {
        if (!active) return
        const transient =
          phase === 'checking' &&
          error instanceof ServiceError &&
          error.status === 503 &&
          error.code === 'SOURCE_UNAVAILABLE' &&
          error.retryAfterSeconds === 10
        setPhase(transient ? 'cooldown' : 'failed')
      }
    }
    void compare()
    return () => {
      active = false
    }
  }, [phase, id, digest, net])
  function refresh() {
    if (busy) return
    save(undefined)
    setPhase('checking')
  }
  return (
    <aside className="vx-revision" data-revised={archived || latest?.status === 'revised' || undefined}>
      {archived && (
        <>
          <strong>
            <CircleAlert size={14} />
            {t('历史价格有修订', 'Historical close revised')}
          </strong>
          <p>
            {utc(recheck.checkedAt, true)} UTC · {t('回查 Coinbase 为 ', 'Coinbase returned ')}
            <b>{usd(recheck.pricesE8[0], 2)}</b>
            {t('，重算中位价为 ', '. Recalculated median ')}
            <b>{usd(recheck.priceE8, 2)}</b>
            {t('。胜负不变，链上按原签名结算。', '. Same outcome. The signed price remains binding.')}
          </p>
        </>
      )}
      <div className="vx-recheck-links">
        <button className="vx-textlink" type="button" disabled={busy} onClick={refresh}>
          <RefreshCw size={13} /> {busy ? t('回查中…', 'Checking…') : t('重新核对三源', 'Recheck prices')}
        </button>
        <a
          className="vx-textlink"
          href={apiPath + 'recheck/?marketId=' + id}
          target="_blank"
          rel="noreferrer"
        >
          {t('对比 JSON', 'Compare JSON')} <ExternalLink size={12} />
        </a>
      </div>
      <div role="status">
        {phase === 'cooldown' ? (
          <p>
            {t(
              '行情暂不可用，稍后自动重试一次（10 秒）。',
              'Prices unavailable. Retrying once in 10 seconds.',
            )}
          </p>
        ) : phase === 'failed' ? (
          <p>{t('本次未能验证三源，稍后可重试。', 'Unable to verify all venues. Retry later.')}</p>
        ) : (
          latest && (
            <p className={latest.resultChanged ? 'vx-loss' : ''}>
              {utc(latest.checkedAt, true)} UTC ·{' '}
              {latest.status === 'match'
                ? t('三源与签名一致。', 'All three prices match.')
                : t('本次回查中位价 ', 'Rechecked median ') +
                  usd(latest.recheckedPriceE8, 2) +
                  t('。', '. ')}
              {latest.resultChanged
                ? t('重算结果不同，链上仍为 ', 'Different outcome. On chain ') + latest.result
                : t('胜负一致。', 'Same outcome.')}
            </p>
          )
        )}
      </div>
    </aside>
  )
}
