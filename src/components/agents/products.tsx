import type { MarketView } from '@/agents/markets'
import { language } from './common'

// Keep the target and its unit together in narrow market rows.
function question(subject: string, condition: string, gap = '') {
  return {
    zh: subject + gap + condition,
    headline: (
      <>
        <span>{subject}</span>
        {gap}
        <wbr />
        <span>{condition}</span>
      </>
    ),
  }
}

export const products = [
  {
    kind: 1,
    ...question('24 小时成交额', '能达到 0.001 ETH 吗？'),
    en: 'Will volume reach 0.001 ETH in 24 hours?',
    metric: ['成交额', 'Volume'],
    rule: '截止前，买入成本与卖出回款合计达到 0.001 ETH 则 YES。重复交易计入成交额。',
    duration: ['24 小时', '24 hours'],
  },
  {
    kind: 2,
    ...question('3 天内会有至少', '5 个地址买入吗？', ' '),
    en: 'Will 5 addresses buy in 3 days?',
    metric: ['买入地址', 'Buyers'],
    rule: '截止前，至少 5 个不同地址买入任一方向则 YES。卖出不扣除地址，同一人可控制多个地址。',
    duration: ['3 天', '3 days'],
  },
  {
    kind: 3,
    ...question('7 天后 YES 持仓量', '能达到 500 份吗？'),
    en: 'Will YES holdings reach 500 in 7 days?',
    metric: ['持仓量', 'Holdings'],
    rule: '截止时，池外持有的 YES 份额达到 500 份则 YES。卖出会减少持仓量。',
    duration: ['7 天', '7 days'],
  },
] as const
export const percent = (n: number) => Number((n / 100).toFixed(2)) + '%'
export const number = (n: number) => n.toLocaleString('en-US')
export function price(wei: string | bigint) {
  const n = BigInt(wei)
  const v = n < 0n ? -n : n
  const tail = (v % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '')
  return (n < 0n ? '-' : '') + (v / 10n ** 18n).toString() + (tail ? '.' + tail : '')
}
export function compact(wei: string | bigint, digits = 7, plus = false) {
  const n = BigInt(wei)
  const abs = n < 0n ? -n : n
  const step = 10n ** BigInt(18 - digits)
  const rounded = ((abs + step / 2n) / step) * step
  if (!rounded && abs) return (n < 0n ? '>-' : '<') + price(step)
  const sign = n < 0n ? '-' : plus && n > 0n ? '+' : ''
  return (rounded !== abs ? '≈ ' : '') + sign + price(rounded)
}
export function closeLabel(m: MarketView, en: boolean, at: number) {
  const t = language(en)
  if (m.status === 'resolved') return t('已结算', 'Settled') + ' · ' + m.result

  const left = Math.floor((Date.parse(m.closesAt) - at) / 1000)
  if (left <= 0 || m.status === 'closed') return t('待结算', 'Closed')
  const min = Math.floor(left / 60),
    h = Math.floor(min / 60),
    d = Math.floor(h / 24)
  if (d) return d + t(' 天 ', 'd ') + (h % 24) + t(' 小时', 'h')
  if (h) return h + t(' 小时 ', 'h ') + (min % 60) + t(' 分', 'm')
  if (min) return min + t(' 分钟', ' min')
  return t('不足 1 分钟', '<1 min')
}
export function Glyph({ kind }: { kind: number }) {
  // Individual vector marks for each on-chain metric. Color is never the only identifier.
  return (
    <svg
      viewBox="0 0 48 48"
      width={48}
      height={48}
      className={'ax-glyph ax-kind' + kind}
      aria-hidden="true"
    >
      <rect x="0" y="0" width="48" height="48" rx="12" fill="currentColor" />
      {kind === 1 ? (
        <g>
          <path d="m9 33 19-10 10 6-19 11z" fill="#95BBFF" />
          {[0, 1, 2].map((i) => (
            <g key={i} transform={'translate(' + (9 + i * 9) + ',' + (23 - i * 7) + ')'}>
              <path d={'M0 3.3 5.4 6v' + (8 + i * 5) + 'L0 ' + (11.3 + i * 5) + 'Z'} fill="#4289FF" />
              <path d={'M5.4 6 11 3.3v' + (8 + i * 5) + 'l-5.6 2.7Z'} fill="#144AC9" />
              <path d="m0 3.3 5.3-3L11 3.3 5.4 6Z" fill="#80B8FF" />
            </g>
          ))}
        </g>
      ) : kind === 2 ? (
        <g>
          <path
            d="m13 31 11-17 11 17H13Z"
            fill="none"
            stroke="#108B81"
            strokeWidth={2.7}
            strokeLinejoin="round"
          />
          {[
            [24, 14],
            [13, 31],
            [35, 31],
          ].map(([x, y]) => (
            <g key={x}>
              <circle cx={x} cy={y + 1} r={6.3} fill="#08726D" />
              <circle cx={x} cy={y - 1} r={5.8} fill="#19B5A5" />
              <circle cx={x - 1.2} cy={y - 2.6} r={2.8} fill="#6DE4C6" />
            </g>
          ))}
        </g>
      ) : (
        <g>
          {['#6234C8', '#9864F4', '#B292FF'].map((c, i) => (
            <g key={i} transform={'translate(0,' + (15 - 7 * i) + ')'}>
              <path d="M8 15 24 8l16 7v2.5L24 25 8 17.5Z" fill="#6840C9" />
              <path d="M8 15 24 7.5 40 15 24 22.5Z" fill={c} />
              <path d="m24 22.5 16-7.5v2.5L24 25Z" fill="#532CA9" />
            </g>
          ))}
        </g>
      )}
    </svg>
  )
}
