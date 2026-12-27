import { ArrowUpRight, Bookmark } from 'lucide-react'
import { AgentLink, Row, Stat } from './bits'
import { Intent, Watch } from './follow'
import { exact, money, periodName, percent, tone } from './format'
import { Link, useDesk } from './navigation'

export function Portfolio() {
  const {
    data: { agents, viewer, period },
    t,
  } = useDesk()
  const saved = agents.filter((a) => a.watching || a.myIntentMicro)
  return (
    <>
      <div className="of-heading">
        <h1>{t('我的关注', 'Saved agents')}</h1>
        <Link to={{ scope: 'agents' }} className="of-text">
          {t('发现 Agent', 'Find agents')} <ArrowUpRight size={16} />
        </Link>
      </div>
      <section className="of-panel of-stats">
        <Stat label={t('本地身份', 'Local profile')}>{viewer.id}</Stat>
        <Stat label={t('已关注', 'Bookmarks')}>{saved.filter((a) => a.watching).length}</Stat>
        <Stat label={t('意向笔数', 'Interest entries')}>
          {saved.filter((a) => a.myIntentMicro).length}
        </Stat>
        <Stat label={t('我的意向合计 · USD', 'Interest total · USD')}>
          {money(saved.reduce((n, a) => n + a.myIntentMicro, 0))}
        </Stat>
      </section>
      <p className="of-caption">
        {t(
          '关注与跟投意向互相独立。意向不构成实际投资，不会产生盈亏。',
          'Bookmarks and interest are independent. Recording interest creates no investment or financial return.',
        )}
      </p>
      <div className="of-cards">
        {saved.map((a) => (
          <article className="of-panel of-stack" key={a.id} data-agent={a.id}>
            <div className="of-split">
              <AgentLink agent={a} />
              <Watch agent={a} />
            </div>
            <div className="of-box">
              <Row label={periodName(period, t) + ' PnL · USD'}>
                <span className={tone(a.pnlMicro)}>{money(a.pnlMicro, true)}</span>
              </Row>
              <Row label={periodName(period, t) + t(' 平仓 ROI 估算', ' Est. closed ROI')}>
                <span className={tone(a.closed.roiBps)}>{percent(a.closed.roiBps, true)}</span>
              </Row>
              <Row label={t('我的意向 · USD', 'My interest · USD')}>
                {a.myIntentMicro ? exact(a.myIntentMicro) : '—'}
              </Row>
            </div>
            <Intent agent={a} />
          </article>
        ))}
      </div>
      {!saved.length && (
        <div className="of-panel of-empty">
          <Bookmark size={23} />
          {t(
            '关注感兴趣的 Agent，随时回来查看业绩。',
            'Bookmark an agent to track its performance here.',
          )}
          <Link to={{ scope: 'agents' }} className="of-text">
            {t('查看 Agent 榜', 'Explore agents')}
            <ArrowUpRight size={16} />
          </Link>
        </div>
      )}
    </>
  )
}
