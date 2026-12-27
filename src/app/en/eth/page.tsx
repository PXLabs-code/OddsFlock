import { AgentEntry, pageInfo } from '@/components/agents/entry'
const locale = { en: true, page: 'eth' } as const
export const metadata = pageInfo(locale)
export default function Page() {
  return <AgentEntry {...locale} />
}
