// Entirely synthetic Data API v2 responses for deterministic tests. The rows
// match docs/v4-data-contract.md. Production never imports this module.
export function wallet(index) {
  return '0x' + String(index).repeat(40)
}

export function fixture(url, asOf, observed = asOf) {
  const { pathname, searchParams: q } = new URL(url)
  const user = q.get('user')
  if (user === wallet(6)) return Response.json({ error: 'fixture outage' }, { status: 503 })
  if (pathname === '/v2/trades' || (pathname === '/v2/activity' && q.get('type') === 'TRADE')) {
    const hash = (n) => '0x' + n.toString(16).padStart(64, '0')
    const event = (age, token_id, side, size, price) => ({
      type: 'TRADE',
      proxy_wallet: user || wallet(8),
      condition_id: hash(1),
      token_id,
      timestamp:
        (q.get('sort_direction') === 'DESC' && !q.has('side') && Number(q.get('start')) > 1
          ? Math.min(asOf, Number(q.get('end')))
          : asOf) - age,
      side,
      price,
      size,
      usdc_size: size * price,
      transaction_hash: hash(age),
      title: 'Coastal wind above 20 knots?',
      outcome: token_id === '1' ? 'Yes' : 'No',
      bio: 'never-save',
    })
    if (q.get('side') === 'BUY') {
      const end = Number(q.get('end'))
      // An hour boundary can be later than server startup. Keep both
      // pagination directions on the same timestamp and a valid stable ID.
      const buy = {
        ...event(20, '1', 'BUY', user === wallet(1) ? 240 : 440, 0.5),
        timestamp: end - 20,
        transaction_hash: hash(end),
      }
      if (user === wallet(3)) delete buy.usdc_size
      return Response.json({ data: [buy], pagination: { next_cursor: null, has_more: false } })
    }
    const data = user
      ? [
          event(1600, '2', 'BUY', 70, 0.29),
          event(2300, '1', 'SELL', 40, 0.65),
          event(2600, '1', 'BUY', 100, 0.25),
        ].filter(
          (x) =>
            (q.get('start') === '1' && !q.has('end')) ||
            (Number(q.get('start')) <= x.timestamp && x.timestamp <= Number(q.get('end'))),
        )
      : [
          event(300, '1', 'SELL', 80, 0.52),
          event(2220, '1', 'SELL', 100, 0.72),
          event(2530, '1', 'BUY', 60, 0.32),
        ]
    return Response.json({ data, pagination: { next_cursor: null, has_more: false } })
  }
  if (pathname === '/v2/leaderboard') {
    const period = q.get('time_period')
    if (period === 'month' && q.get('limit') !== '1000')
      return Response.json({ error: 'fixture limit' }, { status: 429 })
    const sample = [
      { user_id: wallet(2), user_name: 'Birch', rank: 1, pnl: 20 },
      { user_id: wallet(1), user_name: 'Atlas', rank: 2, pnl: 15 },
      { user_id: wallet(3), user_name: 'Cedar', rank: 3, pnl: 0 },
      { user_id: wallet(4), user_name: 'Delta', rank: 4, pnl: -5 },
    ]
    if (period === 'day') sample.splice(0, 1)
    if (period === 'week' && q.get('limit') === '500') {
      return Response.json({
        data: Array.from({ length: 45 }, (_, i) => ({
          user_id: '0x' + (i + 1).toString(16).padStart(40, '0'),
          user_name: 'Demo Pilot ' + String(i + 1).padStart(2, '0'),
          rank: i + 1,
          pnl: i ? 20 - i : 9012345.67,
          profile_image: 'never-return-to-browser',
        })),
      })
    }
    if (!user) return Response.json({ data: sample })
    const x = sample.find((s) => s.user_id === user)
    return Response.json({ data: x ? { ...x, rank_pnl: x.rank } : null })
  }
  if (pathname === '/v2/positions' && q.get('status') === 'CLOSED') {
    const closed = (id, cost, pnl) => ({
      token_id: String(id),
      status: 'CLOSED',
      proxy_wallet: user,
      last_event_at: (q.has('end') ? Math.min(asOf, Number(q.get('end'))) : asOf) - id * 60,
      avg_price: cost > 0 ? 0.5 : 0,
      total_size: cost * 2,
      realized_pnl: pnl,
      total_cost_usdc: 1, // remaining cost on CLOSED is not the historic basis
    })
    let data = [],
      next_cursor = null
    if (user === wallet(1) || user === wallet(5)) {
      if (!q.get('cursor')) {
        data = [closed(1, 40, 20)]
        next_cursor = 'next+/='
      } else if (q.get('cursor') === 'next+/=') data = [closed(2, 60, -5)]
      else throw Error('Invalid cursor')
    } else if (user === wallet(2)) data = [closed(3, 200, 20)]
    else if (user === wallet(3)) data = [closed(4, 0, 1)]
    else if (user === wallet(7)) {
      data =
        q.get('limit') === '500'
          ? [closed(1, 0, -2), closed(2, 40, 4), closed(3, 5, 0)]
          : [closed(1, 0, -2)]
      next_cursor = q.get('limit') === '500' ? null : 'pending'
    } else if (user === wallet(4)) {
      if (q.has('cursor')) return Response.json({ error: 'interrupted' }, { status: 503 })
      data = [closed(5, 10, 1)]
      next_cursor = 'broken'
    }
    return Response.json({ data, pagination: { has_more: !!next_cursor, next_cursor } })
  }
  if (pathname === '/v2/positions' && q.get('status') === 'OPEN') {
    if (q.has('end')) {
      const entry = {
        proxy_wallet: user,
        token_id: '25',
        status: 'OPEN',
        last_event_at: Number(q.get('end')) - 5,
        avg_price: 0.5,
        total_size: 20,
        unrealized_pnl: -2,
        realized_pnl: 0,
      }
      return Response.json({
        data: [entry, { ...entry, token_id: '26', status: 'REDEEMABLE' }],
        pagination: { next_cursor: null },
      })
    }
    return Response.json({
      data: [
        {
          proxy_wallet: user,
          status: 'OPEN',
          title: 'Demo weather market',
          outcome: 'Over 20 degrees',
          event_slug: 'demo-weather',
          current_size: 100,
          current_value: 48.25,
          unrealized_pnl: -15.5,
        },
        ...(user === wallet(2)
          ? [
              {
                proxy_wallet: user,
                status: 'REDEEMABLE',
                title: 'Settled sample',
                outcome: 'Below 10 degrees',
                event_slug: 'settled-sample',
                current_size: 50,
                current_value: 0,
                unrealized_pnl: -21,
              },
            ]
          : []),
      ],
    })
  }
  if (pathname === '/v2/user-pnl') {
    if (q.get('interval') === 'all' && q.get('fidelity') === '1h') {
      // Include both endpoint pairs for requests started on either side of
      // the hour. Ordinary activity fixtures stay anchored to server startup.
      const end = Math.floor(observed / 3600) * 3600
      const closing = user === wallet(1) ? 20 : 25
      return Response.json({
        data: {
          proxy_wallet: user,
          interval: 'all',
          fidelity: '1h',
          points: [
            { timestamp: end - 30 * 86400 - 3600, realized_pnl: 2, unrealized_pnl: 1 },
            { timestamp: end - 30 * 86400, realized_pnl: 2, unrealized_pnl: 1 },
            { timestamp: end - 3600, realized_pnl: closing, unrealized_pnl: -2 },
            { timestamp: end, realized_pnl: closing, unrealized_pnl: -2 },
          ],
        },
      })
    }
    return Response.json({
      data: {
        proxy_wallet: user,
        interval: q.get('interval'),
        fidelity: q.get('fidelity'),
        points: [20, 18, 29, 21, 25, 35].map((n, i) => ({
          timestamp: asOf - (6 - i) * 3600,
          realized_pnl: n,
        })),
      },
    })
  }
  throw Error('Unexpected public API route')
}
