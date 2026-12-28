import { discover } from '@/features/leaderboard/api'
export const runtime = 'nodejs'
export function GET(request: Request) {
  return discover(request, { codes: process.env.ODDSFLOCK_ALERT_CODES })
}
