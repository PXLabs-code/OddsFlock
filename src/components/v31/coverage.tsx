import { ChartNoAxesColumn } from 'lucide-react'
import snapshot from '../../../docs/v4.2-comparison.json'

// Server component. Never send audit inputs, local registrations or observation
// histories to the browser. Only the four published aggregate counts are shown.
const windows = [
  ['day', '日榜', 'Day'],
  ['week', '周榜', 'Week'],
  ['month', '月榜', 'Month'],
  ['all', '总榜', 'All time'],
] as const

export function Coverage({ en }: { en: boolean }) {
  const rows = windows.map(([period, zh, english]) => {
    const r = snapshot.reports.find((row) => row.period === period)
    if (
      !r ||
      !Number.isSafeInteger(r.count) ||
      r.count < 1 ||
      !Number.isSafeInteger(r.after) ||
      r.after < 0 ||
      r.after > r.count
    )
      throw Error('Invalid public coverage report')
    return { label: en ? english : zh, covered: r.after, total: r.count }
  })
  const date = new Date(snapshot.reports[0].asOf * 1000).toISOString().slice(0, 10)
  return (
    <section className="vx-card hx-card hx-explain hx-coverage" aria-labelledby="hx-coverage-title">
      <h2 id="hx-coverage-title">
        <ChartNoAxesColumn size={18} aria-hidden="true" />
        {en ? 'Polymarket data coverage' : 'Polymarket 数据覆盖'}
      </h2>
      <p>
        <time dateTime={date}>{date}</time> UTC · {en ? 'V4.2 sample' : 'V4.2 抽样'}
      </p>
      <p>
        {en
          ? 'How many of the top ten traders by P&L had enough data to estimate closed-position ROI?'
          : '各盈利榜前十名中，有多少能估算已平仓 ROI？'}
      </p>
      <ul>
        {rows.map(({ label, covered, total }) => (
          <li key={label}>
            <span>{label}</span>
            <span className="hx-track" aria-hidden="true">
              <span style={{ width: (100 * covered) / total + '%' }} />
            </span>
            <strong>
              {covered} / {total}
            </strong>
          </li>
        ))}
      </ul>
      <details>
        <summary>{en ? 'How to read these counts' : '如何理解样本覆盖'}</summary>
        <p>
          {en
            ? 'Missing cost data or an incomplete history leaves ROI unknown. A trader can appear on several lists. This snapshot measures coverage only. It cannot establish whole-account returns or prove automation.'
            : '成本缺失或历史记录未读完时，收益率记为未知。不同榜单可能包含同一地址。此处只统计数据覆盖，无法推算账户总回报，也无法证明自动化交易。'}
        </p>
        <a
          className="vx-textlink"
          target="_blank"
          rel="noopener noreferrer"
          href="https://github.com/PXLabs-code/OddsFlock/blob/d5ae109cfc1de27abad17bd6f7cb578049fa6f34/docs/v4.2.md"
        >
          {en ? 'Review the sample on GitHub (Chinese)' : '在 GitHub 查看抽样记录'}
        </a>
      </details>
    </section>
  )
}
