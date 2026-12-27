import { AgentEntry, pageInfo } from '@/components/agents/entry'
const locale = { en: false, page: 'eth' } as const
export const metadata = pageInfo(locale)
export default function Page() {
  return <AgentEntry {...locale} />
}
