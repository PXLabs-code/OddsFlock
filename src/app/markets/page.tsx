import { AgentEntry, pageInfo } from '@/components/agents/entry'
const locale = { en: false, docs: false }
export const metadata = pageInfo(locale)
export default function Page() {
  return <AgentEntry {...locale} />
}
